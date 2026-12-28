import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { ConfigProvider, Effect, Layer, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { SqlClient } from "effect/sql";
import { expect, onTestFinished, test, vi } from "vite-plus/test";

import { Database } from "#/server/database";
import { ClientLabels } from "#/server/ledger/clients";
import { maintainOnce, popOnce, snapshotOnce } from "#/server/ledger/collector";
import { insertRequests, readCollectorState, toRow } from "#/server/ledger/store";
import { ManagementApi, ManagementError } from "#/server/management/api";
import { poolsOf } from "#/server/management/credential";
import type { UsageRead } from "#/server/management/live-read";
import authFiles from "#/server/management/fixtures/auth-files.json";
import usageQueue from "#/server/management/fixtures/usage-queue.json";
import { AuthFiles, UsageRecord } from "#/server/management/schema";
import { tempDir } from "#/server/temp-dir";

const records = usageQueue.map((record) => Schema.decodeUnknownSync(UsageRecord)(record));
const pools = poolsOf(Schema.decodeUnknownSync(AuthFiles)(authFiles));

const fakeApi = (queue: Array<typeof records>, reads: Array<ReadonlyArray<UsageRead>> = []) =>
	Layer.succeed(
		ManagementApi,
		ManagementApi.of({
			authFiles: Effect.die("unused"),
			pools: Effect.succeed(pools),
			popUsage: () => {
				const batch = queue.shift();
				return batch
					? Effect.succeed({ kind: "legacy" as const, records: batch })
					: Effect.fail(
							new ManagementError({ reason: "unreachable", message: "gateway gone", cause: null }),
						);
			},
			apiKeys: Effect.die("unused"),
			config: Effect.die("unused"),
			latestVersion: Effect.die("unused"),
			resetQuota: () => Effect.die("unused"),
			setPriority: () => Effect.die("unused"),
			usageReads: Effect.sync(() => reads.shift() ?? []),
		}),
	);

const layer = (queue: Array<typeof records>, reads: Array<ReadonlyArray<UsageRead>> = []) =>
	Layer.mergeAll(Database, fakeApi(queue, reads), FetchHttpClient.layer).pipe(
		Layer.provide(
			ConfigProvider.layer(
				ConfigProvider.fromUnknown({
					GATEWAI_DB_PATH: join(tempDir("gatewai-collector-"), "c.sqlite"),
				}),
			),
		),
	);

test("popOnce stores the batch and records state; a re-pop of the same ids writes nothing", async () => {
	const result = await Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const first = yield* popOnce;
		const second = yield* popOnce;
		const state = yield* readCollectorState;
		const rows = yield* sql<{ n: number }>`SELECT count(*) AS n FROM requests`;
		return { first, second, state, n: rows[0]?.n };
	}).pipe(Effect.provide(layer([records, records])), Effect.runPromise);
	expect(result.first).toEqual({ popped: records.length, written: records.length });
	expect(result.second).toEqual({ popped: records.length, written: 0 });
	expect(result.n).toBe(records.length);
	expect(result.state.rowsWritten).toBe(records.length);
	expect(result.state.lastError).toBeNull();
	expect(result.state.lastPopAt).not.toBeNull();
});

test("a failing gateway pop fails popOnce, so the loop can record it", async () => {
	const exit = await popOnce.pipe(Effect.provide(layer([])), Effect.exit, Effect.runPromise);
	expect(exit._tag).toBe("Failure");
});

test("failing usage reads surface as a usage error until they recover", async () => {
	const read = (outcome: UsageRead["outcome"], nextAt: string): UsageRead => ({
		read: "claudeUsage",
		authIndex: "a1",
		outcome,
		at: "2026-09-26T11:00:00.000Z",
		nextAt,
		strikes: outcome === "ok" ? 0 : 1,
	});
	const limited = [
		read("limited", "2026-09-26T11:30:00.000Z"),
		{ ...read("limited", "2026-09-26T11:10:00.000Z"), authIndex: "a2" },
		{ ...read("ok", "2026-09-26T11:15:00.000Z"), authIndex: "a3" },
	];
	const result = await Effect.gen(function* () {
		const recorded = yield* snapshotOnce;
		const failing = yield* readCollectorState;
		yield* snapshotOnce;
		const recovered = yield* readCollectorState;
		return { recorded, failing, recovered };
	}).pipe(
		Effect.provide(layer([], [limited, [read("ok", "2026-09-26T11:45:00.000Z")]])),
		Effect.runPromise,
	);
	expect(result.recorded).toBe(pools.credentials.length);
	expect(result.failing.lastSnapshotAt).not.toBeNull();
	expect(result.failing.lastError).toBe(
		"usage: claudeUsage limited x2, next 2026-09-26T11:10:00.000Z",
	);
	expect(result.failing.usageReads).toEqual(limited);
	expect(result.recovered.lastError).toBeNull();
	expect(result.recovered.usageReads).toHaveLength(1);
});

test("maintainOnce rolls up the 48 h before the newest stored request, prunes past 90 days, and records the run", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(Date.parse("2026-09-20T00:00:00.000Z"));
	onTestFinished(() => {
		vi.useRealTimers();
	});
	const base = records[0];
	if (!base) throw new Error("fixture missing record");
	const result = await Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* popOnce;
		yield* insertRequests(
			[
				toRow(
					{ ...base, request_id: "old", timestamp: "2026-06-01T00:00:00Z" },
					"2026-06-01T00:00:00Z",
				),
			],
			ClientLabels.empty(),
		);
		const pruned = yield* maintainOnce;
		const rollups = yield* sql<{ n: number }>`SELECT count(*) AS n FROM request_rollups`;
		const left = yield* sql<{ n: number }>`SELECT count(*) AS n FROM requests`;
		const maintained = yield* sql<{
			value: string;
		}>`SELECT value FROM collector_state WHERE key = 'last_maintenance_at'`;
		return { pruned, rollups: rollups[0]?.n, left: left[0]?.n, maintained: maintained[0]?.value };
	}).pipe(Effect.provide(layer([records])), Effect.runPromise);
	expect(result.pruned).toBe(1);
	expect(result.left).toBe(records.length);
	expect(result.rollups).toBe(1);
	expect(result.maintained).toBe("2026-09-20T00:00:00.000Z");
});

test("a successful pop clears its own stage's error and leaves the other stages' errors", async () => {
	const result = await Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`INSERT INTO collector_state (key, value) VALUES
			('error:snapshot', 'boom'), ('error_at:snapshot', '2026-09-16T00:00:00.000Z'),
			('error:pop', 'stale'), ('error_at:pop', '2026-09-17T00:00:00.000Z')`;
		yield* popOnce;
		return yield* readCollectorState;
	}).pipe(Effect.provide(layer([records])), Effect.runPromise);
	expect(result.lastError).toBe("snapshot: boom");
});

test("alert storage failures preserve the gateway error and successful snapshots until alerts recover", async () => {
	const file = join(tempDir("gatewai-rules-"), "rules.json");
	writeFileSync(file, JSON.stringify({ rules: [{ id: "stall", kind: "stalled", minutes: 15 }] }));
	const outage = new ManagementError({
		reason: "unreachable",
		message: "gateway gone",
		cause: null,
	});
	await Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const api = yield* ManagementApi;
		yield* sql`ALTER TABLE alert_state RENAME TO unavailable`;
		const failure = yield* snapshotOnce.pipe(
			Effect.provideService(ManagementApi, { ...api, pools: Effect.fail(outage) }),
			Effect.flip,
		);
		expect(failure).toBe(outage);
		expect((yield* readCollectorState).lastError).toBe("alerts: collector-only evaluation failed");
		yield* sql`INSERT INTO collector_state (key,value) VALUES ('error:priority','stale')`;
		const recorded = yield* snapshotOnce;
		expect(recorded).toBe(pools.credentials.length);
		expect(yield* sql`SELECT key FROM collector_state WHERE key = 'error:priority'`).toEqual([]);
		const state = yield* readCollectorState;
		expect(state.lastSnapshotAt).not.toBeNull();
		expect(state.lastError).toBe("alerts: evaluation failed");
		yield* sql`ALTER TABLE unavailable RENAME TO alert_state`;
		yield* snapshotOnce;
		expect((yield* readCollectorState).lastError).toBeNull();
	}).pipe(
		Effect.provide(layer([])),
		Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ GATEWAI_ALERTS_FILE: file }))),
		Effect.runPromise,
	);
});
