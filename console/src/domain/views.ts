import { Schema } from "effect";

import { AccountBilling, BillingSummary } from "#/domain/billing";
import { QuotaAnalysis } from "#/domain/analysis";

export const FaultReason = Schema.Literals([
	"unreachable",
	"unauthorized",
	"status",
	"mismatch",
	"internal",
	"render",
]);
export type FaultReason = typeof FaultReason.Type;

const CredentialStatus = Schema.Literals(["active", "cooling", "disabled", "limited", "error"]);

const QuotaWindow = Schema.Struct({
	label: Schema.String,
	usedPercent: Schema.Number,
	resetsAt: Schema.NullOr(Schema.String),
	status: Schema.Literals(["allowed", "limited", "rejected", "unknown"]),
});

const Quota = Schema.Struct({
	observedAt: Schema.NullOr(Schema.String),
	windows: Schema.Array(QuotaWindow),
	credits: Schema.NullOr(Schema.Struct({ balance: Schema.Number, unlimited: Schema.Boolean })),
	onDemand: Schema.NullOr(Schema.Struct({ usedCents: Schema.Number, capCents: Schema.Number })),
	bankedResets: Schema.NullOr(
		Schema.Struct({ available: Schema.Number, expiresAt: Schema.NullOr(Schema.String) }),
	),
	plan: Schema.NullOr(Schema.String),
	overage: Schema.NullOr(Schema.Literals(["allowed", "rejected"])),
});

export const Credential = Schema.Struct({
	name: Schema.String,
	authIndex: Schema.String,
	provider: Schema.String,
	label: Schema.String,
	plan: Schema.NullOr(Schema.String),
	status: CredentialStatus,
	statusMessage: Schema.NullOr(Schema.String),
	cooldowns: Schema.Array(
		Schema.Struct({
			scope: Schema.NullOr(Schema.String),
			model: Schema.NullOr(Schema.String),
			reason: Schema.NullOr(Schema.String),
			until: Schema.NullOr(Schema.String),
		}),
	),
	success: Schema.Number,
	failed: Schema.Number,
	lastRefresh: Schema.NullOr(Schema.String),
	recentRequests: Schema.Array(
		Schema.Struct({ time: Schema.String, success: Schema.Number, failed: Schema.Number }),
	),
	websockets: Schema.NullOr(Schema.Boolean),
	priority: Schema.Number,
	renewsAt: Schema.NullOr(Schema.String),
	quota: Quota,
	billing: Schema.optionalKey(AccountBilling),
	forecasts: Schema.optionalKey(QuotaAnalysis.fields.forecasts),
});

const Context = {
	host: Schema.String,
	operator: Schema.NullOr(Schema.String),
	fetchedAt: Schema.String,
};

const PoolsOk = Schema.Struct({
	ok: Schema.Literal(true),
	pools: Schema.Struct({
		observedAt: Schema.NullOr(Schema.String),
		credentials: Schema.Array(Credential),
		billing: Schema.optionalKey(BillingSummary),
	}),
});

export const PoolsLoaded = Schema.Struct({ ...Context, result: PoolsOk });
export type PoolsLoaded = typeof PoolsLoaded.Type;

export const PoolsView = Schema.Struct({
	...Context,
	result: Schema.Union([
		PoolsOk,
		Schema.Struct({ ok: Schema.Literal(false), reason: FaultReason, message: Schema.String }),
	]),
});
export type PoolsView = typeof PoolsView.Type;

export const ActionResult = Schema.Union([
	Schema.Struct({ ok: Schema.Literal(true) }),
	Schema.Struct({ ok: Schema.Literal(false), reason: FaultReason, message: Schema.String }),
]);
export type ActionResult = typeof ActionResult.Type;

const ViewFault = Schema.Struct({
	ok: Schema.Literal(false),
	host: Schema.String,
	operator: Schema.Null,
	fetchedAt: Schema.String,
	message: Schema.String,
});

export const Preset = Schema.Literals(["24h", "7d", "30d"]);
export type Preset = typeof Preset.Type;

export const LedgerQuery = Schema.Struct({
	preset: Preset,
	credential: Schema.optionalKey(Schema.String),
});
export type LedgerQuery = typeof LedgerQuery.Type;

const Range = Schema.Struct({ from: Schema.String, to: Schema.String });

const WeeklyPoint = Schema.Struct({
	at: Schema.String,
	usedPercent: Schema.Number,
	reset: Schema.Boolean,
	gap: Schema.optionalKey(Schema.Boolean),
});
export type WeeklyPoint = typeof WeeklyPoint.Type;

const AccountName = {
	name: Schema.String,
	label: Schema.String,
	provider: Schema.String,
};

const AccountBurn = {
	...AccountName,
	weekly: QuotaAnalysis.fields.weekly,
	etaAt: Schema.NullOr(Schema.String),
	range: Range,
	history: Schema.Array(WeeklyPoint),
};
export const LedgerAccount = Schema.Struct(AccountBurn);
export type LedgerAccount = typeof LedgerAccount.Type;

export const LedgerLoaded = Schema.Struct({
	ok: Schema.Literal(true),
	...Context,
	observedAt: Schema.NullOr(Schema.String),
	query: LedgerQuery,
	queue: Schema.NullOr(
		Schema.Struct({
			depth: Schema.Natural,
			lost: Schema.Natural,
			oldestSeconds: Schema.NullOr(Schema.Natural),
		}),
	),
	accounts: Schema.Array(LedgerAccount),
	archived: Schema.Array(Schema.Struct(AccountName)),
	selected: Schema.NullOr(Schema.Struct({ ...AccountBurn, cycles: QuotaAnalysis.fields.cycles })),
	error: Schema.NullOr(Schema.String),
});
export type LedgerLoaded = typeof LedgerLoaded.Type;

export const LedgerView = Schema.Union([LedgerLoaded, ViewFault]);
export type LedgerView = typeof LedgerView.Type;

export const Reading = Schema.Union([
	Schema.TaggedStruct("Pending", {}),
	Schema.TaggedStruct("Remaining", { percent: Schema.Number }),
	Schema.TaggedStruct("Requests", { requests: Schema.Number, failed: Schema.Number }),
	Schema.TaggedStruct("Cooling", { cooling: Schema.Boolean }),
	Schema.TaggedStruct("Health", { active: Schema.Boolean }),
	Schema.TaggedStruct("Text", {}),
]);
export type Reading = typeof Reading.Type;

export const RuleView = Schema.Struct({
	id: Schema.String,
	scope: Schema.String,
	condition: Schema.String,
	trigger: Schema.String,
	delivers: Schema.Boolean,
	firing: Schema.Array(
		Schema.Struct({
			subject: Schema.String,
			credential: Schema.String,
			label: Schema.String,
			detail: Schema.String,
			reading: Reading,
			since: Schema.String,
		}),
	),
	clear: Schema.Array(
		Schema.Struct({ subject: Schema.String, detail: Schema.String, reading: Reading }),
	),
	clearSince: Schema.NullOr(Schema.String),
	lastFired: Schema.NullOr(Schema.String),
});
export type RuleView = typeof RuleView.Type;

export const AlertsLoaded = Schema.Struct({
	ok: Schema.Literal(true),
	...Context,
	observedAt: Schema.NullOr(Schema.String),
	rules: Schema.Array(RuleView),
	incidents: Schema.Array(
		Schema.Struct({
			id: Schema.Number,
			rule_id: Schema.String,
			subject: Schema.String,
			what: Schema.String,
			detail: Schema.NullOr(Schema.String),
			started_at: Schema.String,
			ended_at: Schema.NullOr(Schema.String),
			credential: Schema.NullOr(Schema.String),
			label: Schema.String,
			retired: Schema.Boolean,
		}),
	),
	total: Schema.Number,
	page: Schema.Number,
	error: Schema.NullOr(Schema.String),
});
export type AlertsLoaded = typeof AlertsLoaded.Type;

export const AlertsView = Schema.Union([AlertsLoaded, ViewFault]);
export type AlertsView = typeof AlertsView.Type;

export const FiringCount = Schema.NullOr(Schema.Number);

export const ALERTS_PAGE_SIZE = 20;

export class ViewError extends Schema.TaggedError<ViewError>()("ViewError", {
	host: Schema.String,
	operator: Schema.NullOr(Schema.String),
	reason: FaultReason,
	message: Schema.String,
}) {}
