import { Schema } from "effect";
import { expect, test } from "vite-plus/test";

import { poolLimits, primaryWindow } from "#/domain/pools";
import { POOLS_REFETCH_MS, QUOTA_REFRESH_MS } from "#/domain/windows";
import { poolsOf } from "#/server/management/credential";
import fixture from "#/server/management/fixtures/auth-files.json";
import { AuthFiles } from "#/server/management/schema";

const { credentials } = poolsOf(Schema.decodeUnknownSync(AuthFiles)(fixture));

test("the primary window is weekly ahead of 5-hour", () => {
	const claude = credentials.find((c) => c.name === "claude-two@example.com.json");
	if (!claude) throw new Error("fixture missing claude-two");
	expect(claude.quota.windows.map((window) => window.label)[0]).toBe("5-hour");
	expect(primaryWindow(claude)?.label).toBe("weekly");
});

test("a monthly allowance leads ahead of the 5-hour session", () => {
	const base = credentials[0];
	if (!base) throw new Error("fixture empty");
	const monthly = {
		...base,
		quota: {
			...base.quota,
			windows: [
				{ label: "5-hour", usedPercent: 54, resetsAt: null, status: "allowed" as const },
				{ label: "monthly", usedPercent: 11, resetsAt: null, status: "allowed" as const },
			],
		},
	};
	expect(primaryWindow(monthly)?.label).toBe("monthly");
});

test("a reading the gateway refreshes on schedule never shows stale between page refetches", () => {
	const observedAt = "2026-12-21T06:00:00.000Z";
	const first = credentials[0];
	if (!first) throw new Error("fixture empty");
	const quota = { ...first.quota, observedAt };
	const at = (ms: number) => Date.parse(observedAt) + ms;
	expect(poolLimits(quota, at(QUOTA_REFRESH_MS + POOLS_REFETCH_MS)).stale).toBe(false);
	expect(poolLimits(quota, at(2 * QUOTA_REFRESH_MS)).stale).toBe(true);
});
