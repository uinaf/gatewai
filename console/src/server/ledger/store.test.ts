import { join } from "node:path";

import { ConfigProvider, Effect, Layer, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vite-plus/test";

import { migrations } from "#/db/migrations";
import { Database, makeDatabase } from "#/server/database";
import { ClientLabels, hashKey } from "#/server/ledger/clients";
import {
	insertRequests,
	pruneRequests,
	recordQuotaSnapshot,
	readCollectorState,
	rollupSince,
	storeDeliveries,
	toRow,
	upsertCredentials,
} from "#/server/ledger/store";
import { withClaudeUsage } from "#/server/management/claude";
import { poolsOf } from "#/server/management/credential";
import authFiles from "#/server/management/fixtures/auth-files.json";
import usageQueue from "#/server/management/fixtures/usage-queue.json";
import { AuthFiles, UsageRecord } from "#/server/management/schema";
import { tempDir } from "#/server/temp-dir";

const provide = <A, E, R>(layer: Layer.Layer<A, E, R>, path: string) =>
	layer.pipe(
		Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ GATEWAI_DB_PATH: path }))),
	);
const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
	effect.pipe(
		Effect.provide(provide(Database, join(tempDir("gatewai-ledger-"), "l.sqlite"))),
		Effect.runPromise,
	);

const records = usageQueue.map((record) => Schema.decodeUnknownSync(UsageRecord)(record));
const at = "2026-09-16T15:10:00.000Z";

test("receipts roll back with the batch and survive raw row retention", async () => {
	const batch = Array.from({ length: 500 }, (_, index) => ({
		request_id: `delivery-${index}`,
		client_hash: hashKey("fixture"),
		provider: "test",
		model: "test",
		timestamp: at,
	}));
	const store = () => storeDeliveries(batch, ClientLabels.empty(), at);
	await run(
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			yield* sql`CREATE TRIGGER reject BEFORE INSERT ON requests WHEN new.request_id='delivery-250' BEGIN SELECT raise(abort,'storage full'); END`;
			expect((yield* Effect.exit(store()))._tag).toBe("Failure");
			expect(yield* sql`SELECT count(*) AS n FROM usage_receipts`).toEqual([{ n: 0 }]);
			expect(yield* sql`SELECT count(*) AS n FROM requests`).toEqual([{ n: 0 }]);
			yield* sql`DROP TRIGGER reject`;
			expect(yield* store()).toBe(500);
			expect(yield* store()).toBe(0);
			expect(yield* sql`SELECT DISTINCT client_hash FROM requests`).toEqual([
				{ client_hash: hashKey("fixture") },
			]);
			expect(yield* pruneRequests("2027-01-01T00:00:00Z")).toBe(500);
			expect(yield* store()).toBe(0);
			expect((yield* readCollectorState).rowsWritten).toBe(500);
		}),
	);
});

test("a popped batch stores once, hashes the key, and re-pops are no-ops", async () => {
	const rows = records.map((record) => toRow(record, at));
	const registry = new ClientLabels(
		new Map([[hashKey(records[0]?.api_key ?? ""), "macbook"]]),
		new Map(),
	);
	const result = await run(
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const first = yield* insertRequests(rows, registry);
			const second = yield* insertRequests(rows, registry);
			const stored = yield* sql<{
				request_id: string;
				client_hash: string;
				raw: string;
				timestamp: string;
			}>`
				SELECT request_id, client_hash, raw, timestamp FROM requests ORDER BY request_id`;
			const keys = yield* sql<{
				hash: string;
				label: string | null;
			}>`SELECT hash, label FROM client_keys`;
			return { first, second, stored, keys };
		}),
	);
	expect(result.first).toBe(rows.length);
	expect(result.second).toBe(0);
	expect(result.stored).toHaveLength(rows.length);
	for (const row of result.stored) {
		expect(row.client_hash).toMatch(/^[a-f0-9]{64}$/);
		expect(row.raw).not.toContain(records[0]?.api_key ?? "never");
		expect(row.raw).not.toMatch(/"(latency_ms|ttft_ms)":/);
		expect(row.timestamp.endsWith("Z")).toBe(true);
	}
	expect(result.keys.map((key) => key.label)).toContain("macbook");
});

test("a record without request_id gets a stable content hash id and cache writes are kept", async () => {
	const base = records[0];
	if (!base) throw new Error("fixture missing record");
	const { request_id: _id, ...anonymous } = base;
	const first = toRow(anonymous, at);
	const again = toRow(anonymous, "2026-09-16T15:11:00.000Z");
	expect(first.request_id).toMatch(/^hash:[a-f0-9]{32}$/);
	expect(again.request_id).toBe(first.request_id);
	expect(first.tokens_cache_write).toBe(base.token_breakdown?.input?.cache_write_tokens ?? -1);
});

test("a label removed from the registry reverts to a fingerprint", async () => {
	const rows = records.map((record) => toRow(record, at));
	const hash = rows[0]?.client_hash ?? "";
	const labels = await run(
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			yield* insertRequests(rows, new ClientLabels(new Map([[hash, "macbook"]]), new Map()));
			yield* insertRequests(rows, ClientLabels.empty());
			return yield* sql<{
				label: string | null;
			}>`SELECT label FROM client_keys WHERE hash = ${hash}`;
		}),
	);
	expect(labels[0]?.label).toBeNull();
});

test("quota snapshots record only changes; credentials upsert", async () => {
	const { credentials } = poolsOf(Schema.decodeUnknownSync(AuthFiles)(authFiles));
	const codex = credentials.find((credential) => credential.provider === "codex");
	if (!codex) throw new Error("fixture missing codex");
	const drained = {
		...codex,
		quota: {
			...codex.quota,
			windows: codex.quota.windows.map((window) => ({ ...window, usedPercent: 100 })),
		},
	};
	const result = await run(
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			yield* upsertCredentials(credentials, at);
			yield* upsertCredentials(credentials, "2026-09-16T16:00:00.000Z");
			const a = yield* recordQuotaSnapshot(codex, at);
			const b = yield* recordQuotaSnapshot(codex, at);
			const c = yield* recordQuotaSnapshot(drained, at);
			const rows = yield* sql<{
				n: number;
			}>`SELECT count(*) AS n FROM quota_snapshots WHERE credential = ${codex.name}`;
			const creds = yield* sql<{
				name: string;
				last_seen: string;
			}>`SELECT name, last_seen FROM credentials ORDER BY name`;
			return { a, b, c, n: rows[0]?.n, creds };
		}),
	);
	expect([result.a, result.b, result.c]).toEqual([true, false, true]);
	expect(result.n).toBe(2);
	expect(result.creds).toHaveLength(credentials.length);
	expect(result.creds[0]?.last_seen).toBe("2026-09-16T16:00:00.000Z");
});

test("a fresh observation confirms unchanged quota, but polling a cached reading does not", async () => {
	const { credentials } = poolsOf(Schema.decodeUnknownSync(AuthFiles)(authFiles));
	const account = credentials.find((c) => c.quota.windows.length > 0);
	if (!account) throw new Error("fixture missing quota");
	const written = await run(
		Effect.gen(function* () {
			yield* upsertCredentials([account], at);
			const results = [];
			for (const minutes of [0, 9, 10, 10, 11, 20]) {
				const observedAt = new Date(Date.parse(at) + minutes * 60_000).toISOString();
				const sample = { ...account, quota: { ...account.quota, observedAt } };
				results.push(
					yield* recordQuotaSnapshot(
						sample,
						new Date(Date.parse(observedAt) + results.length * 60_000).toISOString(),
					),
				);
			}
			return results;
		}),
	);
	expect(written).toEqual([true, false, true, false, false, true]);
});

test("claude resets that jitter across a second boundary record one snapshot", async () => {
	const { credentials } = poolsOf(Schema.decodeUnknownSync(AuthFiles)(authFiles));
	const claude = credentials.find((credential) => credential.provider === "claude");
	if (!claude) throw new Error("fixture missing claude");
	const read = (resetsAt: string) =>
		withClaudeUsage(
			{ observedAt: null, credentials: [claude] },
			new Map([
				[
					claude.authIndex,
					{
						observedAt: at,
						value: {
							five_hour: { utilization: 12, resets_at: resetsAt },
							seven_day: { utilization: 40, resets_at: "2026-09-30T06:00:00.412Z" },
						},
					},
				],
			]),
		).credentials[0] ?? claude;
	const first = read("2026-09-26T11:49:59.534Z");
	const second = read("2026-09-26T11:50:00.287Z");
	expect(second.quota.windows).toEqual(first.quota.windows);
	const written = await run(
		Effect.gen(function* () {
			yield* upsertCredentials([claude], at);
			return [
				yield* recordQuotaSnapshot(first, at),
				yield* recordQuotaSnapshot(second, "2026-09-16T15:10:30.000Z"),
			];
		}),
	);
	expect(written).toEqual([true, false]);
});

test("0005 rounds stored claude resets and drops the duplicate runs it exposes", async () => {
	const path = join(tempDir("gatewai-ledger-"), "l.sqlite");
	const released = Object.fromEntries(
		Object.entries(migrations).filter(([id]) => id < "0005"),
	) as Partial<typeof migrations>;
	const quota = (used: number, resetsAt: string) =>
		JSON.stringify({
			windows: [{ label: "5-hour", usedPercent: used, resetsAt, status: "allowed" }],
			credits: null,
			plan: null,
			overage: null,
		});
	const seeded: Array<readonly [string, string]> = [
		["claude-a.json", quota(10, "2026-09-26T11:49:59.534Z")],
		["codex-a.json", quota(5, "2026-09-26T11:49:59.000Z")],
		["claude-a.json", quota(10, "2026-09-26T11:50:00.287Z")],
		["claude-a.json", quota(10, "2026-09-26T11:49:59.993Z")],
		["codex-a.json", quota(5, "2026-09-26T11:49:59.000Z")],
		["claude-a.json", quota(11, "2026-09-26T11:50:00.100Z")],
		["claude-a.json", quota(11, "2026-09-26T11:49:59.700Z")],
	];
	await Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`INSERT INTO credentials ${sql.insert([
			{ name: "claude-a.json", provider: "claude", label: "a", first_seen: at, last_seen: at },
			{ name: "codex-a.json", provider: "codex", label: "a", first_seen: at, last_seen: at },
		])}`;
		for (const [credential, value] of seeded) {
			yield* sql`INSERT INTO quota_snapshots ${sql.insert({ credential, observed_at: at, recorded_at: at, quota: value })}`;
		}
	}).pipe(Effect.provide(provide(makeDatabase(released), path)), Effect.runPromise);

	const rows = await Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		return yield* sql<{
			credential: string;
			quota: string;
		}>`SELECT credential, quota FROM quota_snapshots ORDER BY id`;
	}).pipe(Effect.provide(provide(Database, path)), Effect.runPromise);
	expect(rows).toEqual([
		{ credential: "claude-a.json", quota: quota(10, "2026-09-26T11:50:00.000Z") },
		{ credential: "codex-a.json", quota: quota(5, "2026-09-26T11:49:59.000Z") },
		{ credential: "codex-a.json", quota: quota(5, "2026-09-26T11:49:59.000Z") },
		{ credential: "claude-a.json", quota: quota(11, "2026-09-26T11:50:00.000Z") },
	]);
});

test("rollups aggregate per hour and pruning keeps exactly the 90-day window", async () => {
	const base = records[0];
	if (!base) throw new Error("fixture missing record");
	const make = (id: string, timestamp: string, failed: boolean) =>
		toRow({ ...base, request_id: id, timestamp, failed }, at);
	const rows = [
		make("a", "2026-09-16T14:05:00Z", false),
		make("b", "2026-09-16T14:50:00Z", true),
		make("c", "2026-09-16T15:01:00Z", false),
		make("inside-90d", "2026-06-19T00:00:00Z", false),
		make("outside-90d", "2026-06-17T00:00:00Z", false),
	];
	const result = await run(
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			yield* insertRequests(rows, ClientLabels.empty());
			yield* rollupSince("2026-09-16T14:00:00.000Z");
			yield* rollupSince("2026-09-16T14:30:00.000Z");
			const rollups = yield* sql<{ hour: string; requests: number; failed: number }>`
				SELECT hour, requests, failed FROM request_rollups ORDER BY hour`;
			const pruned = yield* pruneRequests(at);
			const left = yield* sql<{ n: number }>`SELECT count(*) AS n FROM requests`;
			return { rollups, pruned, left: left[0]?.n };
		}),
	);
	expect(result.rollups).toEqual([
		{ hour: "2026-09-16T14:00:00.000Z", requests: 2, failed: 1 },
		{ hour: "2026-09-16T15:00:00.000Z", requests: 1, failed: 0 },
	]);
	expect(result.pruned).toBe(1);
	expect(result.left).toBe(4);
});

test("the ledger keeps quota headers only, and 0007 scrubs cookies stored before", async () => {
	const base = records[0];
	if (!base) throw new Error("fixture missing record");
	const kept = {
		"X-Codex-Primary-Used-Percent": ["1"],
		"Anthropic-Ratelimit-Unified-5h-Utilization": ["0.4"],
		"Retry-After": ["30"],
		"Request-Id": ["req_1"],
	};
	const headers = {
		...kept,
		"Set-Cookie": ["__cf_bm=secret; HttpOnly"],
		"set-cookie": ["_cfuvid=secret"],
		"Content-Security-Policy": ["default-src 'none'"],
		"Cf-Ray": ["8f00"],
	};
	const row = toRow({ ...base, response_headers: headers }, at);
	expect(row.raw).not.toContain("secret");
	expect(JSON.parse(row.raw).response_headers).toEqual(kept);

	const path = join(tempDir("gatewai-ledger-"), "l.sqlite");
	const released = Object.fromEntries(
		Object.entries(migrations).filter(([id]) => id < "0007"),
	) as Partial<typeof migrations>;
	const stored = JSON.stringify({
		model: "gpt-6.1-sol",
		response_headers: {
			"X-Codex-Primary-Used-Percent": ["1"],
			"Set-Cookie": ["__cf_bm=secret; HttpOnly"],
		},
	});
	await insertRequests([{ ...row, raw: stored }], ClientLabels.empty()).pipe(
		Effect.provide(provide(makeDatabase(released), path)),
		Effect.runPromise,
	);
	const [after] = await Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		return yield* sql<{ raw: string }>`SELECT raw FROM requests`;
	}).pipe(Effect.provide(provide(Database, path)), Effect.runPromise);
	expect(JSON.parse(after?.raw ?? "{}")).toEqual({
		model: "gpt-6.1-sol",
		response_headers: { "X-Codex-Primary-Used-Percent": ["1"] },
	});
});
