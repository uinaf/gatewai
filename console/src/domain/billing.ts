import { Schema } from "effect";

const Interval = Schema.Literals(["monthly", "annual"]);
const Amount = Schema.Finite.check(
	Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
);
const Currency = Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/));

export const AccountBilling = Schema.Struct({
	plan: Schema.NullOr(Schema.String),
	amount: Schema.NullOr(Amount),
	currency: Schema.NullOr(Currency),
	interval: Schema.NullOr(Interval),
	monthly: Schema.NullOr(Amount),
	renewsAt: Schema.NullOr(Schema.String),
	estimated: Schema.Boolean,
	shared: Schema.Boolean,
});
export type AccountBilling = typeof AccountBilling.Type;

export const BillingSummary = Schema.Struct({
	totals: Schema.Array(Schema.Struct({ currency: Currency, monthly: Schema.Finite })),
	unknown: Schema.Natural,
	next: Schema.NullOr(
		Schema.Struct({ label: Schema.String, renewsAt: Schema.String, estimated: Schema.Boolean }),
	),
});
export type BillingSummary = typeof BillingSummary.Type;

const currencies = new Set(Intl.supportedValuesOf("currency"));
const Text = Schema.NonEmptyString.check(Schema.isTrimmed());
const Subscription = Schema.Struct({
	accounts: Schema.NonEmptyArray(Text),
	plan: Schema.optionalKey(Text),
	amount: Schema.optionalKey(Amount),
	currency: Schema.optionalKey(Currency.check(Schema.makeFilter((code) => currencies.has(code)))),
	interval: Schema.optionalKey(Interval),
	renewsAt: Schema.optionalKey(
		Schema.String.check(
			Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/),
			Schema.makeFilter(
				(date) =>
					Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date,
			),
		),
	),
});

export const SubscriptionsFile = Schema.Struct({ subscriptions: Schema.Array(Subscription) }).check(
	Schema.makeFilter(
		({ subscriptions }) => {
			const accounts = subscriptions.flatMap((s) => s.accounts);
			return new Set(accounts).size === accounts.length;
		},
		{ description: "each account name must occur only once" },
	),
);
