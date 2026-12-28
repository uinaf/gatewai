import { Schema } from "effect";

import { QUOTA_REFRESH_MS } from "#/domain/windows";

import type { Observation } from "#/server/management/live-read";
import type { Credential, Pools } from "#/server/management/credential";
import {
	claudeResetAt,
	type Quota,
	type QuotaWindow,
	type WindowStatus,
} from "#/server/management/quota";

export const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage?cedar_ember=1";
export const CLAUDE_USAGE_TTL_MS = QUOTA_REFRESH_MS;
export const CLAUDE_HEADERS: Readonly<Record<string, string>> = {
	Authorization: "Bearer $TOKEN$",
	"Content-Type": "application/json",
	"anthropic-beta": "oauth-2025-04-20",
	"User-Agent": "claude-cli/2.1.280 (external, cli)",
};

const ClaudeWindow = Schema.Struct({
	utilization: Schema.optional(Schema.Union([Schema.Number, Schema.String])),
	resets_at: Schema.optional(Schema.NullOr(Schema.String)),
});

const ClaudeLimit = Schema.Struct({
	kind: Schema.optional(Schema.NullOr(Schema.String)),
	percent: Schema.optional(Schema.NullOr(Schema.Union([Schema.Number, Schema.String]))),
	resets_at: Schema.optional(Schema.NullOr(Schema.String)),
	is_active: Schema.optional(Schema.NullOr(Schema.Boolean)),
	scope: Schema.optional(
		Schema.NullOr(
			Schema.Struct({
				model: Schema.optional(
					Schema.NullOr(
						Schema.Struct({
							display_name: Schema.optional(Schema.NullOr(Schema.String)),
						}),
					),
				),
			}),
		),
	),
});

const ExtraUsage = Schema.Struct({
	is_enabled: Schema.optional(Schema.NullOr(Schema.Boolean)),
	monthly_limit: Schema.optional(Schema.NullOr(Schema.Number)),
	used_credits: Schema.optional(Schema.NullOr(Schema.Number)),
});

const Grant = Schema.Struct({
	resets_total: Schema.optional(Schema.NullOr(Schema.Number)),
	resets_left: Schema.optional(Schema.NullOr(Schema.Number)),
	starts_at: Schema.optional(Schema.NullOr(Schema.String)),
	ends_at: Schema.optional(Schema.NullOr(Schema.String)),
});

const CedarEmber = Schema.Struct({
	eligible: Schema.optional(Schema.NullOr(Schema.Boolean)),
	grants: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
});

export const ClaudeUsage = Schema.Struct({
	five_hour: Schema.optional(Schema.NullOr(ClaudeWindow)),
	seven_day: Schema.optional(Schema.NullOr(ClaudeWindow)),
	limits: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
	extra_usage: Schema.optional(Schema.NullOr(ExtraUsage)),
	cedar_ember: Schema.optional(Schema.NullOr(CedarEmber)),
});
export type ClaudeUsage = typeof ClaudeUsage.Type;

const finite = (value: number | string | null | undefined): number | null => {
	if (value === undefined || value === null) return null;
	const n = typeof value === "string" ? Number(value) : value;
	return Number.isFinite(n) ? n : null;
};

const percent = (value: number): number => Math.min(100, Math.max(0, Math.round(value)));

const status = (used: number): WindowStatus => (used >= 100 ? "limited" : "allowed");

const fromWindow = (
	label: string,
	window: typeof ClaudeWindow.Type | null | undefined,
): QuotaWindow | null => {
	const used = finite(window?.utilization);
	if (used === null) return null;
	const usedPercent = percent(used);
	return {
		label,
		usedPercent,
		resetsAt: claudeResetAt(window?.resets_at),
		status: status(usedPercent),
	};
};

const decodeLimit = Schema.decodeUnknownOption(ClaudeLimit);

const fableLimit = (usage: ClaudeUsage): QuotaWindow | null => {
	const candidates = (usage.limits ?? []).flatMap((entry) => {
		const limit = decodeLimit(entry);
		if (limit._tag === "None") return [];
		const kind = (limit.value.kind ?? "").trim().toLowerCase();
		const model = (limit.value.scope?.model?.display_name ?? "").trim().toLowerCase();
		const used = finite(limit.value.percent);
		if (kind !== "weekly_scoped" || used === null) return [];
		if (model !== "fable" && model !== "fable 5") return [];
		return [{ limit: limit.value, used, active: limit.value.is_active === true }];
	});
	const chosen = candidates.find((candidate) => candidate.active) ?? candidates[0];
	if (!chosen) return null;
	const usedPercent = percent(chosen.used);
	return {
		label: "weekly fable",
		usedPercent,
		resetsAt: claudeResetAt(chosen.limit.resets_at),
		status: status(usedPercent),
	};
};

const HOUR_MS = 3_600_000;
const PERIOD_MS: Readonly<Record<string, number>> = { "5-hour": 5 * HOUR_MS };
const WEEK_MS = 7 * 24 * HOUR_MS;

const withinPeriod =
	(observedAt: string) =>
	(window: QuotaWindow): QuotaWindow => {
		if (!window.resetsAt) return window;
		const period = PERIOD_MS[window.label] ?? WEEK_MS;
		const ahead = Date.parse(window.resetsAt) - Date.parse(observedAt);
		return ahead > period + HOUR_MS ? { ...window, resetsAt: null } : window;
	};

const claudeWindows = (
	usage: ClaudeUsage | undefined,
	observedAt: string,
): ReadonlyArray<QuotaWindow> => {
	if (!usage) return [];
	return [
		fromWindow("5-hour", usage.five_hour),
		fromWindow("weekly", usage.seven_day),
		fableLimit(usage),
	]
		.filter((window): window is QuotaWindow => window !== null)
		.map(withinPeriod(observedAt));
};

const onDemandOf = (usage: ClaudeUsage | undefined): Quota["onDemand"] => {
	const extra = usage?.extra_usage;
	const cap = extra?.monthly_limit;
	if (!extra?.is_enabled || cap == null || !Number.isFinite(cap) || cap <= 0) return null;
	const used = extra.used_credits;
	return {
		usedCents: used != null && Number.isFinite(used) ? Math.max(0, used) : 0,
		capCents: cap,
	};
};

const decodeGrant = Schema.decodeUnknownOption(Grant);

const bankedResetsOf = (
	usage: ClaudeUsage | undefined,
	observedAt: string,
): Pick<Quota, "bankedResets" | "bankedResetsObservedAt"> => {
	const ember = usage?.cedar_ember;
	if (ember?.eligible === false) return { bankedResets: null, bankedResetsObservedAt: observedAt };
	if (!ember?.eligible || !ember.grants) return { bankedResets: null };
	const now = Date.parse(observedAt);
	let complete = true;
	const grants = ember.grants.flatMap((entry) => {
		const grant = decodeGrant(entry);
		if (grant._tag === "None") {
			complete = false;
			return [];
		}
		const {
			resets_total: total,
			resets_left: left,
			starts_at: startsAt,
			ends_at: endsAt,
		} = grant.value;
		const ends = endsAt ? Date.parse(endsAt) : Number.NaN;
		const starts = startsAt == null ? now : Date.parse(startsAt);
		if (
			!total ||
			total < 1 ||
			left == null ||
			left < 0 ||
			left > total ||
			!Number.isFinite(ends) ||
			!Number.isFinite(starts)
		) {
			complete = false;
			return [];
		}
		if (left < 1 || ends <= now || starts > now) return [];
		return [{ left, ends }];
	});
	return {
		...(complete ? { bankedResetsObservedAt: observedAt } : {}),
		bankedResets:
			grants.length === 0
				? null
				: {
						available: grants.reduce((sum, grant) => sum + grant.left, 0),
						expiresAt: new Date(Math.min(...grants.map((grant) => grant.ends))).toISOString(),
					},
	};
};

export const withClaudeUsage = (
	pools: Pools,
	usage: ReadonlyMap<string, Observation<ClaudeUsage> | undefined>,
): Pools => ({
	...pools,
	credentials: pools.credentials.map((credential): Credential => {
		if (credential.provider !== "claude") return credential;
		const observation = usage.get(credential.authIndex);
		if (!observation) return credential;
		const { value: read, observedAt } = observation;
		const windows = claudeWindows(read, observedAt);
		const onDemand = onDemandOf(read);
		const resets = bankedResetsOf(read, observedAt);
		return {
			...credential,
			quota: {
				...credential.quota,
				...(windows.length ? { windows, observedAt, windowObservedAt: undefined } : {}),
				onDemand,
				...resets,
			},
		};
	}),
});
