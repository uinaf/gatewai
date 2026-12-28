import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigProvider, Effect, Schema } from "effect";
import { test, expect } from "vite-plus/test";
import { SubscriptionsFile } from "#/domain/billing";
import { withBilling } from "#/server/billing";
import { tempDir } from "#/server/temp-dir";

const accounts = ["a", "b", "c", "d", "e"].map((name) => ({
	name,
	label: name.toUpperCase(),
	plan: "provider",
	renewsAt: "2099-05-03T00:00:00Z",
	quota: { resetsAt: "2098-01-01" },
}));
const load = (subscriptions?: unknown[]) => {
	const env: Record<string, string> = {};
	if (subscriptions) {
		const file = join(tempDir("billing-"), "subscriptions.json");
		writeFileSync(file, JSON.stringify({ subscriptions }));
		env.GATEWAI_SUBSCRIPTIONS_FILE = file;
	}
	return Effect.runPromise(
		withBilling(accounts).pipe(
			Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))),
		),
	);
};

test("one shared payment, monthly equivalents by currency and earliest renewal", async () => {
	const { credentials, billing } = await load([
		{
			accounts: ["a", "b"],
			plan: "team",
			amount: 126,
			currency: "USD",
			interval: "annual",
			renewsAt: "2099-01-01",
		},
		{ accounts: ["c"], amount: 5, currency: "USD", interval: "monthly" },
		{ accounts: ["d"], amount: 10, currency: "EUR", interval: "monthly" },
		{ accounts: ["e"], currency: "USD", interval: "annual" },
		{ accounts: ["absent"], amount: 123, currency: "USD", interval: "monthly" },
	]);
	expect(billing).toEqual({
		totals: [
			{ currency: "EUR", monthly: 10 },
			{ currency: "USD", monthly: 15.5 },
		],
		unknown: 1,
		next: { label: "A", renewsAt: "2099-01-01", estimated: false },
	});
	expect(credentials[0].billing).toMatchObject({
		shared: true,
		plan: "team",
		monthly: 10.5,
		amount: 126,
	});
	expect(credentials[1].billing).toEqual(credentials[0].billing);
	expect(credentials[4].billing).toMatchObject({ monthly: null, renewsAt: null });
	expect(credentials[0].quota).toEqual(accounts[0].quota);
});

test("without config, retain provider metadata and show unknown prices", async () => {
	const { credentials, billing } = await load();
	expect(credentials[0].billing).toMatchObject({
		plan: "provider",
		renewsAt: accounts[0].renewsAt,
		estimated: true,
		amount: null,
		monthly: null,
	});
	expect(billing.totals).toEqual([]);
	expect(billing.unknown).toBe(5);
});

test("distinguish free from incomplete prices and ignore expired renewal dates", async () => {
	const { credentials, billing } = await load([
		{ accounts: ["a"], amount: 0, currency: "USD", interval: "monthly", renewsAt: "2000-01-01" },
		{ accounts: ["b"], amount: 24, currency: "USD" },
		{ accounts: ["c"], amount: 24, interval: "monthly" },
	]);
	expect(billing.totals).toEqual([{ currency: "USD", monthly: 0 }]);
	expect(billing.unknown).toBe(4);
	expect(credentials[0].billing.renewsAt).toBeNull();
});

test("reject invalid fields and ambiguous ownership", () => {
	for (const fields of [
		{ amount: -1 },
		{ currency: "$" },
		{ currency: "ZZZ" },
		{ interval: "weekly" },
		{ renewsAt: "2027-02-29" },
		{ accounts: [] },
		{ accounts: [" "] },
		{ accounts: ["b"] },
	]) {
		expect(
			Schema.is(SubscriptionsFile)({
				subscriptions: [{ accounts: ["a"], ...fields }, { accounts: ["b"] }],
			}),
		).toBe(false);
	}
});

test("reject misspelled keys without taking the view down", async () => {
	const { billing } = await load([
		{ accounts: ["a"], amount: 10, currency: "USD", interval: "monthly", renewAt: "2099-05-01" },
	]);
	expect(billing.totals).toEqual([]);
});
