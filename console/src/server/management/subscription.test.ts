import { expect, test } from "vite-plus/test";

import { credentialOf } from "#/server/management/credential";
import type { AuthFile } from "#/server/management/schema";
import { nextMonthly, withRenewals } from "#/server/management/subscription";

const now = Date.parse("2026-10-03T12:00:00Z");

test("a renewal still ahead is kept as is", () => {
	expect(nextMonthly("2026-10-04T11:36:12Z", now)).toBe("2026-10-04T11:36:12.000Z");
});

test("a past anchor rolls to its next monthly anniversary", () => {
	expect(nextMonthly("2026-03-15T15:54:42Z", now)).toBe("2026-10-15T15:54:42.000Z");
	expect(nextMonthly("2025-10-03T11:00:00Z", now)).toBe("2026-11-03T11:00:00.000Z");
});

test("an anniversary past a short month's end lands on its last day", () => {
	expect(nextMonthly("2026-01-31T00:00:00Z", Date.parse("2027-02-10T00:00:00Z"))).toBe(
		"2027-02-28T00:00:00.000Z",
	);
});

test("codex renews from the token's paid-until claim, claude from the profile's start", () => {
	const file = (provider: string, until?: string): AuthFile => ({
		id: provider,
		name: provider,
		auth_index: provider,
		provider,
		status: "active",
		disabled: false,
		...(until ? { id_token: { chatgpt_subscription_active_until: until } } : {}),
	});
	const pools = withRenewals(
		{
			observedAt: null,
			credentials: [
				credentialOf(file("codex", "2026-09-04T11:36:12Z")),
				credentialOf(file("claude")),
				credentialOf(file("xai")),
			],
		},
		new Map([["claude", { organization: { subscription_created_at: "2026-09-07T06:13:26Z" } }]]),
		now,
	);
	expect(pools.credentials.map((credential) => credential.renewsAt)).toEqual([
		"2026-10-04T11:36:12.000Z",
		"2026-10-07T06:13:26.000Z",
		null,
	]);
});
