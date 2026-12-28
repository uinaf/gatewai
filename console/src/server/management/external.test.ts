import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "vite-plus/test";

import {
	EXTERNAL_QUOTAS_STALE_MS,
	readExternalCredentials,
	withExternalCredentials,
} from "#/server/management/external";
import type { Credential, Pools } from "#/server/management/credential";

const withDir = (use: (dir: string) => void) => {
	const dir = mkdtempSync(join(tmpdir(), "gatewai-external-"));
	try {
		use(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
};

const snapshot = (observedAt: string) => ({
	observedAt,
	credentials: [
		{
			provider: "ollama",
			name: "ollama-example",
			authIndex: "ollama-example",
			label: "example · Max",
			status: "active",
			statusMessage: null,
			windows: [
				{
					label: "session",
					usedPercent: 20,
					resetsAt: "2026-12-05T11:35:41Z",
					status: "allowed",
				},
				{
					label: "weekly",
					usedPercent: 53,
					resetsAt: "2026-12-08T08:47:23Z",
					status: "allowed",
				},
			],
		},
	],
});

test("reads valid snapshots, skips broken and hidden files, and marks stale snapshots as errors", () => {
	withDir((dir) => {
		const now = Date.parse("2026-12-05T08:45:00Z");
		writeFileSync(join(dir, "ollama.json"), JSON.stringify(snapshot("2026-12-05T08:43:00Z")));
		writeFileSync(join(dir, ".tmp.json"), JSON.stringify(snapshot("2026-12-05T08:43:00Z")));
		writeFileSync(join(dir, "broken.json"), "{not json");
		mkdirSync(join(dir, "nested"));

		const { credentials: fresh, complete } = readExternalCredentials(dir, now);
		expect(complete).toBe(false);
		expect(fresh).toHaveLength(1);
		expect(fresh[0]?.provider).toBe("ollama");
		expect(fresh[0]?.status).toBe("active");
		expect(fresh[0]?.quota.windows.map((w) => [w.label, w.usedPercent])).toEqual([
			["session", 20],
			["weekly", 53],
		]);

		const { credentials: stale } = readExternalCredentials(
			dir,
			now + EXTERNAL_QUOTAS_STALE_MS + 1000,
		);
		expect(stale[0]?.status).toBe("error");
		expect(stale[0]?.statusMessage).toBe("external quota snapshot is stale.");
		expect(stale[0]?.quota.windows).toEqual([]);
	});
});

test("a snapshot refreshed during the read is still current", () => {
	withDir((dir) => {
		const now = Date.parse("2026-12-05T08:45:00Z");
		writeFileSync(
			join(dir, "fresh.json"),
			JSON.stringify(snapshot(new Date(now + 1).toISOString())),
		);
		expect(readExternalCredentials(dir, now).complete).toBe(true);
	});
});

test("merges external credentials without overriding gateway-managed authIndex entries", () => {
	const managed: Credential = {
		name: "claude-a.json",
		authIndex: "fef930e2f90628c2",
		provider: "claude",
		label: "a@example.com",
		plan: null,
		status: "active",
		statusMessage: null,
		cooldowns: [],
		success: 5,
		failed: 0,
		lastRefresh: null,
		recentRequests: [],
		websockets: null,
		priority: 1,
		renewsAt: null,
		quota: {
			observedAt: null,
			windows: [],
			credits: null,
			onDemand: null,
			bankedResets: null,
			plan: null,
			overage: null,
		},
	};
	const extra: Credential = {
		...managed,
		name: "ollama-b",
		authIndex: "0000000000000001",
		provider: "ollama",
		label: "b@gmail.com",
	};
	const pools: Pools = { observedAt: "2026-12-05T08:45:00Z", credentials: [managed] };
	const merged = withExternalCredentials(pools, {
		complete: true,
		credentials: [{ ...extra, authIndex: managed.authIndex }, extra],
	});
	expect(merged.credentials.map((c) => c.name)).toEqual(["claude-a.json", "ollama-b"]);
});
