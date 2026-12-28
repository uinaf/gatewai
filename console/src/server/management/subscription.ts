import { Schema } from "effect";

import type { Credential, Pools } from "#/server/management/credential";

export const CLAUDE_PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";
export const CLAUDE_PROFILE_TTL_MS = 6 * 60 * 60 * 1000;

export const ClaudeProfile = Schema.Struct({
	organization: Schema.optional(
		Schema.NullOr(
			Schema.Struct({
				subscription_created_at: Schema.optional(Schema.NullOr(Schema.String)),
			}),
		),
	),
});
export type ClaudeProfile = typeof ClaudeProfile.Type;

const monthsAfter = (start: Date, months: number): Date => {
	const year = start.getUTCFullYear();
	const month = start.getUTCMonth() + months;
	const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
	const at = new Date(start);
	at.setUTCFullYear(year, month, Math.min(start.getUTCDate(), last));
	return at;
};

export const nextMonthly = (anchor: string | null | undefined, now: number): string | null => {
	if (!anchor) return null;
	const start = new Date(anchor);
	if (Number.isNaN(start.getTime())) return null;
	const today = new Date(now);
	let months = Math.max(
		0,
		(today.getUTCFullYear() - start.getUTCFullYear()) * 12 +
			today.getUTCMonth() -
			start.getUTCMonth() -
			1,
	);
	while (monthsAfter(start, months).getTime() <= now) months += 1;
	return monthsAfter(start, months).toISOString();
};

export const withRenewals = (
	pools: Pools,
	profiles: ReadonlyMap<string, ClaudeProfile | undefined>,
	now: number,
): Pools => ({
	...pools,
	credentials: pools.credentials.map((credential): Credential => {
		const anchor =
			credential.provider === "claude"
				? profiles.get(credential.authIndex)?.organization?.subscription_created_at
				: credential.renewsAt;
		const renewsAt = nextMonthly(anchor, now);
		return renewsAt === credential.renewsAt ? credential : { ...credential, renewsAt };
	}),
});
