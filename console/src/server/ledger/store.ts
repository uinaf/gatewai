import { createHash } from "node:crypto";

import { Array as Arr, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

import { type ClientLabels, hashKey } from "#/server/ledger/clients";
import type { Credential } from "#/server/management/credential";
import { UsageRead } from "#/server/management/live-read";
import { type Delivery, QueueStatus, type UsageRecord } from "#/server/management/schema";
import { failureReason } from "#/server/management/status";

const RAW_RETENTION_DAYS = 90;
const CHUNK = 200;
const QUOTA_SAMPLE_MS = 10 * 60_000;

const iso = (value: string): string => {
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? new Date(parsed).toISOString() : value;
};

export type RequestRow = {
	readonly request_id: string;
	readonly timestamp: string;
	readonly client_hash: string;
	readonly provider: string;
	readonly model: string;
	readonly auth_index: string | null;
	readonly source: string | null;
	readonly stream: number;
	readonly failed: number;
	readonly error_status: number | null;
	readonly error_message: string | null;
	readonly tokens_input: number;
	readonly tokens_cached: number;
	readonly tokens_cache_write: number;
	readonly tokens_output: number;
	readonly tokens_reasoning: number;
	readonly reasoning_effort: string | null;
	readonly service_tier: string | null;
	readonly user_agent: string | null;
	readonly raw: string;
	readonly received_at: string;
};

const KEPT_HEADERS = [
	"anthropic-ratelimit-",
	"x-codex-",
	"x-ratelimit-",
	"retry-after",
	"request-id",
	"x-request-id",
];
const keepsHeader = (name: string): boolean => {
	const lower = name.toLowerCase();
	return KEPT_HEADERS.some((kept) =>
		kept.endsWith("-") ? lower.startsWith(kept) : lower === kept,
	);
};

export const toRow = (
	record: UsageRecord,
	receivedAt: string,
	clientHash = hashKey(record.api_key ?? ""),
): RequestRow => {
	const { api_key: _key, fail, response_headers: headers, ...fields } = record;
	const rest = headers
		? {
				...fields,
				response_headers: Object.fromEntries(
					Object.entries(headers).filter(([name]) => keepsHeader(name)),
				),
			}
		: fields;
	const breakdown = record.token_breakdown;
	const requestId =
		record.request_id ??
		`hash:${createHash("sha256").update(JSON.stringify(rest)).digest("hex").slice(0, 32)}`;
	return {
		request_id: requestId,
		timestamp: iso(record.timestamp),
		client_hash: clientHash,
		provider: record.provider,
		model: record.model,
		auth_index: record.auth_index ?? null,
		source: record.source ?? null,
		stream: record.stream ? 1 : 0,
		failed: record.failed ? 1 : 0,
		error_status: record.failed ? (fail?.status_code ?? null) : null,
		error_message: record.failed ? failureReason(fail?.body) : null,
		tokens_input: breakdown?.input?.uncached_tokens ?? 0,
		tokens_cached: breakdown?.input?.cache_read_tokens ?? 0,
		tokens_cache_write: breakdown?.input?.cache_write_tokens ?? 0,
		tokens_output: breakdown?.output?.total_tokens ?? 0,
		tokens_reasoning: breakdown?.output?.reasoning_tokens ?? 0,
		reasoning_effort: record.reasoning_effort ?? null,
		service_tier: record.service_tier ?? null,
		user_agent: record.user_agent ?? null,
		raw: JSON.stringify(rest),
		received_at: receivedAt,
	};
};

export const insertRequests = (rows: ReadonlyArray<RequestRow>, registry: ClientLabels) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		if (rows.length === 0) return 0;
		let written = 0;
		yield* sql.withTransaction(
			Effect.gen(function* () {
				for (const chunk of Arr.chunksOf(rows, CHUNK)) {
					const inserted =
						yield* sql`INSERT OR IGNORE INTO requests ${sql.insert(chunk)} RETURNING 1`;
					written += inserted.length;
				}
				const seen = new Map<string, string>();
				for (const row of rows) {
					const last = seen.get(row.client_hash);
					if (!last || row.timestamp > last) seen.set(row.client_hash, row.timestamp);
				}
				for (const [hash, lastSeen] of seen) {
					const label = registry.get(hash) ?? null;
					yield* sql`INSERT INTO client_keys ${sql.insert({ hash, label, first_seen: lastSeen, last_seen: lastSeen })}
						ON CONFLICT (hash) DO UPDATE SET
							last_seen = max(last_seen, excluded.last_seen),
							label = excluded.label`;
				}
			}),
		);
		return written;
	});

export const recordQueue = (queue: QueueStatus | null, blocked: boolean, storageError: boolean) =>
	writeCollectorState({
		usage_queue: queue ? JSON.stringify(queue) : null,
		usage_blocked: blocked ? new Date().toISOString() : null,
		usage_storage_error: storageError ? 1 : null,
	});

export const storeDeliveries = (
	records: ReadonlyArray<Delivery>,
	registry: ClientLabels,
	receivedAt: string,
	status?: { readonly queue: QueueStatus | null; readonly storageError: boolean },
) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		return yield* sql.withTransaction(
			Effect.gen(function* () {
				if (status) yield* recordQueue(status.queue, false, status.storageError);
				if (!Arr.isReadonlyArrayNonEmpty(records)) return 0;
				const ids = Arr.map(records, (record) => ({ id: record.request_id }));
				if (new Set(ids.map((row) => row.id)).size !== ids.length)
					return yield* Effect.fail(new Error("duplicate delivery id"));
				const added = yield* sql<{
					id: string;
				}>`INSERT INTO usage_receipts ${sql.insert(ids)} ON CONFLICT(id) DO NOTHING RETURNING id`;
				const fresh = new Set(added.map((row) => row.id));
				const rows = records
					.filter((record) => fresh.has(record.request_id))
					.map(({ client_hash, ...record }) => toRow(record, receivedAt, client_hash));
				const written = yield* insertRequests(rows, registry);
				if (written !== rows.length)
					return yield* Effect.fail(new Error("usage delivery was not stored"));
				if (written > 0) yield* incrementRowsWritten(written);
				return written;
			}),
		);
	});

export const upsertCredentials = (credentials: ReadonlyArray<Credential>, seenAt: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		for (const credential of credentials) {
			yield* sql`INSERT INTO credentials ${sql.insert({
				name: credential.name,
				provider: credential.provider,
				label: credential.label,
				auth_index: credential.authIndex,
				first_seen: seenAt,
				last_seen: seenAt,
			})} ON CONFLICT (name) DO UPDATE SET
				provider = excluded.provider, label = excluded.label,
				auth_index = excluded.auth_index, last_seen = excluded.last_seen`;
		}
	});

export const recordQuotaSnapshot = (credential: Credential, recordedAt: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const quota = JSON.stringify({
			windows: credential.quota.windows,
			credits: credential.quota.credits,
			plan: credential.quota.plan,
			overage: credential.quota.overage,
		});
		const observedAt = credential.quota.observedAt ? iso(credential.quota.observedAt) : recordedAt;
		const [last] = yield* sql<{
			quota: string;
			observed_at: string;
		}>`SELECT quota, observed_at FROM quota_snapshots
			WHERE credential = ${credential.name} ORDER BY id DESC LIMIT 1`;
		if (last?.quota === quota) {
			if (!credential.quota.observedAt || credential.quota.windows.length === 0) return false;
			if (!(Date.parse(observedAt) - Date.parse(last.observed_at) >= QUOTA_SAMPLE_MS)) return false;
		}
		yield* sql`INSERT INTO quota_snapshots ${sql.insert({
			credential: credential.name,
			observed_at: observedAt,
			recorded_at: recordedAt,
			quota,
		})}`;
		return true;
	});

export const rollupSince = (since: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const floor = `${since.slice(0, 13)}:00:00.000Z`;
		yield* sql.withTransaction(
			Effect.gen(function* () {
				yield* sql`DELETE FROM request_rollups WHERE hour >= ${floor}`;
				yield* sql`INSERT INTO request_rollups
					SELECT substr(timestamp, 1, 13) || ':00:00.000Z' AS hour, client_hash, provider, model,
						coalesce(auth_index, '') AS auth_index,
						count(*), sum(failed), sum(tokens_input), sum(tokens_cached), sum(tokens_cache_write),
						sum(tokens_output), sum(tokens_reasoning), sum(coalesce(latency_ms, 0)),
						sum(coalesce(ttft_ms, 0))
					FROM requests WHERE timestamp >= ${floor}
					GROUP BY hour, client_hash, provider, model, coalesce(auth_index, '')`;
			}),
		);
	});

export const pruneRequests = (now: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const cutoff = new Date(Date.parse(now) - RAW_RETENTION_DAYS * 86_400_000).toISOString();
		yield* sql`DELETE FROM requests WHERE timestamp < ${cutoff}`;
		const [count] = yield* sql<{ n: number }>`SELECT changes() AS n`;
		return count?.n ?? 0;
	});

const decodeUsageReads = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(UsageRead)));
const usageReadsOf = (value: string | undefined): Effect.Effect<ReadonlyArray<UsageRead>> =>
	value
		? decodeUsageReads(value).pipe(
				Effect.catch((error) =>
					Effect.logError("collector_state: invalid usage_reads", error.message).pipe(
						Effect.as([]),
					),
				),
			)
		: Effect.succeed([]);

const decodeQueue = Schema.decodeUnknownOption(Schema.fromJsonString(QueueStatus));
export const readCollectorState = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const rows = yield* sql<{ key: string; value: string }>`SELECT key, value FROM collector_state`;
	const map = new Map(rows.map((row) => [row.key, row.value]));
	const errors = [...map]
		.filter(([key]) => key.startsWith("error:"))
		.map(([key, value]) => ({
			stage: key.slice(6),
			value,
			at: map.get(`error_at:${key.slice(6)}`) ?? "",
		}))
		.sort((a, b) => b.at.localeCompare(a.at));
	const latest = errors[0];
	const snapshot = decodeQueue(map.get("usage_queue"));
	const queue = snapshot._tag === "Some" ? snapshot.value : null;
	const blocked = map.get("usage_blocked");
	const blockedAt = blocked === "1" ? null : blocked;
	const showBlocked = blocked !== undefined && (!latest || (blockedAt ?? "") > latest.at);
	return {
		queue: queue
			? {
					depth: queue.depth,
					lost: queue.lost,
					oldestSeconds: queue.oldest_at
						? Math.max(0, Math.floor((Date.now() - Date.parse(queue.oldest_at)) / 1000))
						: null,
				}
			: null,
		blocked: blocked !== undefined,
		lastPopAt: map.get("last_pop_at") ?? null,
		lastPopCount: Number(map.get("last_pop_count") ?? 0),
		storageError: map.get("usage_storage_error") === "1",
		rowsWritten: Number(map.get("rows_written") ?? 0),
		lastSnapshotAt: map.get("last_snapshot_at") ?? null,
		startedAt: map.get("started_at") ?? null,
		lastError: showBlocked
			? "usage batch blocked: invalid records retained on gateway"
			: latest
				? `${latest.stage}: ${latest.value}`
				: null,
		lastErrorAt: (showBlocked ? blockedAt : latest?.at) || null,
		usageReads: yield* usageReadsOf(map.get("usage_reads")),
	};
});

export const writeCollectorState = (entries: Record<string, string | number | null>) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		for (const [key, value] of Object.entries(entries)) {
			if (value === null) {
				yield* sql`DELETE FROM collector_state WHERE key = ${key}`;
			} else {
				yield* sql`INSERT INTO collector_state ${sql.insert({ key, value: String(value) })}
					ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
			}
		}
	});

export const incrementRowsWritten = (by: number) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`INSERT INTO collector_state (key, value) VALUES ('rows_written', ${String(by)})
			ON CONFLICT (key) DO UPDATE SET
				value = CAST(CAST(value AS INTEGER) + CAST(${by} AS INTEGER) AS TEXT)`;
	});
