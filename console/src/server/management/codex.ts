import { Schema } from "effect";

import type { Observation } from "#/server/management/live-read";
import type { Credential, Pools } from "#/server/management/credential";
import type { QuotaWindow, WindowStatus } from "#/server/management/quota";

export const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
export const codexHeaders = (accountId: string): Readonly<Record<string, string>> => ({
	Authorization: "Bearer $TOKEN$",
	"Content-Type": "application/json",
	"User-Agent": "codex_cli_rs/0.76.0 (Debian 13.0.0; x86_64) WindowsTerminal",
	"Chatgpt-Account-Id": accountId,
});

const Window = Schema.Struct({
	used_percent: Schema.optional(Schema.Number),
	limit_window_seconds: Schema.optional(Schema.Number),
	reset_at: Schema.optional(Schema.Number),
});

const RateLimit = Schema.Struct({
	allowed: Schema.optional(Schema.Boolean),
	limit_reached: Schema.optional(Schema.Boolean),
	primary_window: Schema.optional(Schema.NullOr(Window)),
	secondary_window: Schema.optional(Schema.NullOr(Window)),
});

const ResetCredits = Schema.Struct({
	available_count: Schema.optional(Schema.NullOr(Schema.Number)),
});

const Credits = Schema.Struct({
	balance: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
	unlimited: Schema.optional(Schema.NullOr(Schema.Boolean)),
});

export const CodexUsage = Schema.Struct({
	plan_type: Schema.optional(Schema.String),
	rate_limit: Schema.optional(Schema.NullOr(RateLimit)),
	rate_limit_reset_credits: Schema.optional(Schema.NullOr(ResetCredits)),
	credits: Schema.optional(Schema.NullOr(Credits)),
});
export type CodexUsage = typeof CodexUsage.Type;

const label = (seconds: number | undefined): string => {
	if (seconds === 18_000) return "5-hour";
	if (seconds === 604_800) return "weekly";
	if (seconds !== undefined && seconds >= 2_419_200 && seconds <= 2_678_400) return "monthly";
	return seconds ? `${Math.round(seconds / 60)}m` : "window";
};

const status = (used: number, limit: typeof RateLimit.Type): WindowStatus => {
	if (limit.allowed === false) return "rejected";
	return limit.limit_reached === true || used >= 100 ? "limited" : "allowed";
};

const codexWindows = (usage: CodexUsage | undefined): ReadonlyArray<QuotaWindow> => {
	const limit = usage?.rate_limit;
	if (!limit) return [];
	return [limit.primary_window, limit.secondary_window].flatMap((window) => {
		if (!window || window.used_percent === undefined) return [];
		const used = Math.min(100, Math.max(0, Math.round(window.used_percent)));
		return [
			{
				label: label(window.limit_window_seconds),
				usedPercent: used,
				resetsAt: window.reset_at ? new Date(window.reset_at * 1000).toISOString() : null,
				status: status(used, limit),
			},
		];
	});
};

export const withCodexUsage = (
	pools: Pools,
	usage: ReadonlyMap<string, Observation<CodexUsage> | undefined>,
): Pools => ({
	...pools,
	credentials: pools.credentials.map((credential): Credential => {
		if (credential.provider !== "codex") return credential;
		const observation = usage.get(credential.authIndex);
		if (!observation) return credential;
		const { value: read, observedAt } = observation;
		const windows = codexWindows(read);
		const available = read?.rate_limit_reset_credits?.available_count;
		const bankedResets =
			available != null && Number.isFinite(available) && available >= 1
				? { available: Math.trunc(available), expiresAt: null }
				: null;
		const balance = Number(read?.credits?.balance ?? Number.NaN);
		const credits = Number.isFinite(balance)
			? { balance, unlimited: read?.credits?.unlimited === true }
			: credential.quota.credits;
		if (windows.length === 0) {
			if (!bankedResets && credits === credential.quota.credits) return credential;
			return { ...credential, quota: { ...credential.quota, bankedResets, credits } };
		}
		return {
			...credential,
			plan: credential.plan ?? read?.plan_type ?? null,
			quota: {
				...credential.quota,
				windows,
				windowObservedAt: undefined,
				bankedResets,
				credits,
				observedAt,
			},
		};
	}),
});
