import { Effect, Option } from "effect";
import { HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { expect, test } from "vite-plus/test";

import { bankedFact } from "#/components/ledger/account";
import { AccountChart } from "#/components/ledger/account-chart";
import type { LedgerAccount, LedgerLoaded, LedgerQuery } from "#/domain/views";
import { LedgerPageNoDeps } from "#/pages/Ledger";
import { AppRoute } from "#/routes";

const now = "2026-09-25T12:00:00Z";
const account: LedgerAccount = {
	name: "studio",
	label: "studio",
	provider: "claude",
	weekly: { left: 49, burned: 14, observedAt: now, resetsAt: "2026-09-27T12:00:00Z" },
	etaAt: "2026-09-26T12:00:00Z",
	range: { from: "2026-09-18T12:00:00Z", to: now },
	history: [
		{ at: "2026-09-20T12:00:00Z", usedPercent: 75, reset: false },
		{ at: "2026-09-21T12:00:00Z", usedPercent: 5, reset: true },
		{ at: "2026-09-23T12:00:00Z", usedPercent: 20, reset: false, gap: true },
		{ at: now, usedPercent: 51, reset: false },
	],
};

const loaded = (
	query: LedgerQuery,
	accounts: ReadonlyArray<LedgerAccount>,
	selected: LedgerLoaded["selected"] = null,
): LedgerLoaded => ({
	ok: true,
	host: "fixture",
	operator: null,
	fetchedAt: now,
	observedAt: now,
	query,
	accounts,
	archived: [],
	queue: null,
	selected,
	error: null,
});

const page = (url: string) => {
	const route = Option.getOrThrow(AppRoute.parse(url));
	if (route._tag !== "Ledger") throw new Error(`${url} is not a ledger route`);
	return Effect.map(HtmlScene.make(LedgerPageNoDeps, { route }), (scene) =>
		scene.keepPending("pools"),
	);
};

const run = <A, E>(effect: Effect.Effect<A, E, never>) => Effect.runPromise(effect);

test("a tile leads with the last day's burn and says when the quota runs out", () =>
	run(
		Effect.scoped(
			Effect.map(page("/ledger"), (scene) => {
				scene
					.loaded("ledger", loaded({ preset: "7d" }, [account]))
					.expect(Locator.className("tile"))
					.toHaveText(/claude\s*studio\s*14\s*%.*49% left\s*runs out ≈ 1d 0h/)
					.expect(Locator.attr("href", /credential=studio/))
					.toExist();
			}),
		),
	));

test("stale, resetting and new accounts never show a forecast", () =>
	run(
		Effect.scoped(
			Effect.gen(function* () {
				const { weekly: _, ...unread } = account;
				for (const [item, text] of [
					[
						{ ...account, weekly: { ...account.weekly!, observedAt: "2026-09-25T11:00:00Z" } },
						"last reading 1h 00m ago",
					],
					[{ ...account, etaAt: null }, "resets 2d 0h"],
					[
						{ ...account, etaAt: null, weekly: { ...account.weekly!, burned: null } },
						"collecting the first 24h",
					],
					[{ ...unread, history: [] }, "no weekly quota readings yet"],
				] as const) {
					const scene = yield* page("/ledger");
					scene
						.loaded("ledger", loaded({ preset: "7d" }, [item]))
						.expect(Locator.text(text))
						.toExist();
					expect(scene.query(Locator.text("runs out", { exact: false }))).toBeUndefined();
				}
			}),
		),
	));

test("an old alert link opens the account with its facts", () =>
	run(
		Effect.scoped(
			Effect.map(page("/ledger?credential=studio&preset=30d&tab=quota"), (scene) => {
				const query = { preset: "30d", credential: "studio" } as const;
				const cycles = [
					{ from: "2026-09-20", to: "2026-09-27", usedPercent: 51 },
					{ from: "2026-09-13", to: "2026-09-20", usedPercent: 75 },
				].map((cycle) => ({ ...cycle, label: "weekly", complete: true }));
				scene
					.loaded("ledger", loaded(query, [account], { ...account, cycles }))
					.expect(Locator.className("account-facts"))
					.toHaveText(/runs out\s*≈ 1d 0h\s*resets\s*2d 0h/);
				expect(scene.all(Locator.attr("data-busy"))).toHaveLength(0);
				expect(scene.all(Locator.className("quiet-line"))).toHaveLength(1);
				scene.expect(Locator.text("75% used")).toExist();
			}),
		),
	));

test("data for another range stays dimmed while the chosen one loads", () =>
	run(
		Effect.scoped(
			Effect.map(page("/ledger?credential=studio&preset=24h"), (scene) => {
				const query = { preset: "7d", credential: "studio" } as const;
				scene.loaded("ledger", loaded(query, [account], { ...account, cycles: [] }));
				expect(scene.all(Locator.attr("data-busy")).length).toBeGreaterThan(0);
			}),
		),
	));

test("the chart breaks its line at resets and gaps and ends at the last reading", () =>
	run(
		Effect.scoped(
			Effect.map(HtmlScene.make(AccountChart, { account, eta: account.etaAt }), (scene) => {
				const path = scene.query(Locator.attr("class", "burn-line"))?.attrs?.d;
				expect(path?.match(/M/g)).toHaveLength(3);
				expect(path).toMatch(/H500\.00 V112\.20$/);
				scene.expect(Locator.attr("class", "burn-forecast")).toExist();
			}),
		),
	));

test("a banked reset past its deadline no longer counts as available", () => {
	const at = Date.parse(now);
	const expired = "2026-09-25T11:00:00Z";
	expect(bankedFact({ available: 2, expiresAt: "2026-09-26T12:00:00Z" }, at)).toBe(
		"2, first expires in 1d 0h",
	);
	expect(bankedFact({ available: 2, expiresAt: expired }, at)).toBe("1");
	expect(bankedFact({ available: 1, expiresAt: expired }, at)).toBeNull();
});
