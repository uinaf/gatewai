import { readFile } from "node:fs/promises";

import { Clock, Config, Effect, Schema } from "effect";

import { type AccountBilling, type BillingSummary, SubscriptionsFile } from "#/domain/billing";

type Subscription = (typeof SubscriptionsFile.Type.subscriptions)[number];

const subscriptions = Config.String("GATEWAI_SUBSCRIPTIONS_FILE").pipe(
	Config.withDefault(""),
	Effect.flatMap((file) =>
		file === ""
			? Effect.succeed({ subscriptions: [] })
			: Effect.tryPromise(() => readFile(file, "utf8")).pipe(
					Effect.flatMap(
						Schema.decodeUnknownEffect(Schema.fromJsonString(SubscriptionsFile), {
							onExcessProperty: "error",
						}),
					),
				),
	),
	Effect.catch(() =>
		Effect.logWarning("billing: cannot read or validate GATEWAI_SUBSCRIPTIONS_FILE").pipe(
			Effect.as({ subscriptions: [] }),
		),
	),
);

interface Account {
	readonly name: string;
	readonly label: string;
	readonly plan?: string | null;
	readonly renewsAt?: string | null;
}

const consensus = (values: ReadonlyArray<string | null | undefined>) => {
	const known = new Set(values.filter((value) => value != null && value.trim() !== ""));
	return known.size === 1 ? ([...known][0] ?? null) : null;
};

const details = (
	subscription: Subscription,
	members: ReadonlyArray<Account>,
	now: number,
): AccountBilling => {
	const { amount = null, currency = null, interval = null } = subscription;
	const providerDate = consensus(members.map((member) => member.renewsAt));
	const configured = subscription.renewsAt;
	const renewsAt =
		configured !== undefined
			? configured >= new Date(now).toISOString().slice(0, 10)
				? configured
				: null
			: interval !== "annual" && providerDate && Date.parse(providerDate) > now
				? providerDate
				: null;
	return {
		plan: subscription.plan ?? consensus(members.map((member) => member.plan)),
		amount,
		currency,
		interval,
		monthly:
			amount === null || currency === null || interval === null
				? null
				: amount / (interval === "annual" ? 12 : 1),
		renewsAt,
		estimated: renewsAt !== null && configured === undefined,
		shared: subscription.accounts.length > 1,
	};
};

export const withBilling = Effect.fn("withBilling")(function* <A extends Account>(
	credentials: ReadonlyArray<A>,
) {
	const registry = yield* subscriptions;
	const now = yield* Clock.currentTimeMillis;
	const accounts = new Map(credentials.map((account) => [account.name, account]));
	const configured = new Map<string, AccountBilling>();
	for (const subscription of registry.subscriptions) {
		const members = subscription.accounts.flatMap((name) => accounts.get(name) ?? []);
		const billing = details(subscription, members, now);
		for (const member of members) configured.set(member.name, billing);
	}
	const enriched = credentials.map((credential) => ({
		...credential,
		billing:
			configured.get(credential.name) ??
			details({ accounts: [credential.name] }, [credential], now),
	}));
	const counted = new Set<AccountBilling>();
	const totals = new Map<string, number>();
	let unknown = 0;
	let next: BillingSummary["next"] = null;
	for (const { billing, label } of enriched) {
		if (counted.has(billing)) continue;
		counted.add(billing);
		const { monthly, currency, renewsAt, estimated } = billing;
		if (monthly === null || currency === null) unknown++;
		else totals.set(currency, (totals.get(currency) ?? 0) + monthly);
		if (renewsAt && (!next || Date.parse(renewsAt) < Date.parse(next.renewsAt))) {
			next = { label, renewsAt, estimated };
		}
	}
	const billing: BillingSummary = {
		totals: [...totals]
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([currency, monthly]) => ({ currency, monthly })),
		unknown,
		next,
	};
	return { credentials: enriched, billing };
});
