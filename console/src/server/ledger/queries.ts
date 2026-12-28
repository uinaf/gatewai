import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";

import { type Range, previousRange } from "#/ledger-range";

type Dimension = "client" | "model" | "provider" | "credential" | "effort" | "tier" | "agent";

const RAW_ONLY: ReadonlySet<Dimension> = new Set(["effort", "tier", "agent"]);

export type { Range } from "#/ledger-range";

export interface BreakdownRow {
	readonly key: string;
	readonly label: string;
	readonly name?: string;
	readonly requests: number;
	readonly previousRequests: number;
	readonly errorRate: number;
	readonly tokens: number;
	readonly previousTokens: number;
	readonly tokensInput: number;
	readonly cached: number;
	readonly tokensCacheWrite: number;
	readonly tokensOutput: number;
	readonly tokensReasoning: number;
	readonly lastAt: string | null;
	readonly share: ReadonlyArray<{
		readonly model: string;
		readonly provider: string;
		readonly share: number;
	}>;
}

export interface QuotaPoint {
	readonly at: string;
	readonly label: string;
	readonly usedPercent: number;
	readonly gap?: boolean;
	readonly reset: boolean;
}

const column: Record<Dimension, string> = {
	client: "client_hash",
	model: "model",
	provider: "provider",
	credential: "coalesce(auth_index, '')",
	effort: "coalesce(reasoning_effort, '')",
	tier: "coalesce(service_tier, '')",
	agent: "coalesce(user_agent, '')",
};

const RAW_RETENTION_MS = 90 * 86_400_000;
const HOUR_MS = 3_600_000;
const usesRollups = (range: Range, now: number = Date.now()): boolean =>
	Date.parse(range.from) < now - RAW_RETENTION_MS;

const rolledWithRawTail = (sql: SqlClient.SqlClient, range: Range, now: number) => {
	const rawFrom = Math.ceil((now - RAW_RETENTION_MS) / HOUR_MS) * HOUR_MS;
	const boundary = new Date(Math.min(rawFrom, Date.parse(range.to))).toISOString();
	return sql`
		SELECT hour AS at, client_hash, provider, model, auth_index, requests, failed, tokens_input,
			tokens_cached, tokens_cache_write, tokens_output, tokens_reasoning
		FROM request_rollups WHERE hour >= ${range.from} AND hour < ${boundary}
		UNION ALL
		SELECT timestamp, client_hash, provider, model, coalesce(auth_index, ''), 1, coalesce(failed, 0),
			coalesce(tokens_input, 0), coalesce(tokens_cached, 0), coalesce(tokens_cache_write, 0),
			coalesce(tokens_output, 0), coalesce(tokens_reasoning, 0)
		FROM requests WHERE timestamp >= ${boundary} AND timestamp < ${range.to}`;
};

const labelOf = (by: Dimension, key: string, labels: ReadonlyMap<string, string>): string =>
	labels.get(key) ??
	(by === "client" ? key.slice(0, 16) : key || (RAW_ONLY.has(by) ? "—" : "unknown"));

interface Totals {
	readonly key: string;
	readonly requests: number;
	readonly failed: number;
	readonly tokens: number;
	readonly tokens_input: number;
	readonly cached: number;
	readonly tokens_cache_write: number;
	readonly tokens_output: number;
	readonly tokens_reasoning: number;
}

const rolledBreakdown = (
	by: Dimension,
	range: Range,
	labels: ReadonlyMap<string, string>,
	now: number,
) =>
	Effect.gen(function* () {
		if (RAW_ONLY.has(by)) return [] as ReadonlyArray<BreakdownRow>;
		const sql = yield* SqlClient.SqlClient;
		const previous = previousRange(range);
		const key = sql.literal(by === "credential" ? "auth_index" : column[by]);
		const inRange = rolledWithRawTail(sql, range, now);
		const current = yield* sql<Totals>`
			SELECT ${key} AS key, sum(requests) AS requests, sum(failed) AS failed,
				sum(tokens_input + tokens_cached + tokens_cache_write + tokens_output) AS tokens,
				sum(tokens_input) AS tokens_input, sum(tokens_cached) AS cached,
				sum(tokens_cache_write) AS tokens_cache_write, sum(tokens_output) AS tokens_output,
				sum(tokens_reasoning) AS tokens_reasoning
			FROM (${inRange}) GROUP BY ${key} ORDER BY requests DESC`;
		const before = yield* sql<{ key: string; requests: number; tokens: number }>`
			SELECT ${key} AS key, sum(requests) AS requests,
				sum(tokens_input + tokens_cached + tokens_cache_write + tokens_output) AS tokens
			FROM (${rolledWithRawTail(sql, previous, now)}) GROUP BY ${key}`;
		const models =
			by === "model"
				? []
				: yield* sql<{ key: string; model: string; provider: string; requests: number }>`
			SELECT ${key} AS key, model, provider, sum(requests) AS requests FROM (${inRange})
			GROUP BY ${key}, model, provider ORDER BY requests DESC`;
		const beforeByKey = new Map(before.map((row) => [row.key, row]));
		return current.map((row): BreakdownRow => {
			const prev = beforeByKey.get(row.key);
			return {
				key: row.key,
				label: labelOf(by, row.key, labels),
				requests: row.requests,
				previousRequests: prev?.requests ?? 0,
				errorRate: row.requests === 0 ? 0 : row.failed / row.requests,
				tokens: row.tokens,
				previousTokens: prev?.tokens ?? 0,
				tokensInput: row.tokens_input,
				cached: row.cached,
				tokensCacheWrite: row.tokens_cache_write,
				tokensOutput: row.tokens_output,
				tokensReasoning: row.tokens_reasoning,
				lastAt: null,
				share: models
					.filter((m) => m.key === row.key)
					.map((m) => ({
						model: m.model,
						provider: m.provider,
						share: row.requests === 0 ? 0 : m.requests / row.requests,
					})),
			};
		});
	});

export const breakdown = (
	by: Dimension,
	range: Range,
	labels: ReadonlyMap<string, string>,
	now: number = Date.now(),
) =>
	Effect.gen(function* () {
		if (usesRollups(range, now)) return yield* rolledBreakdown(by, range, labels, now);
		const sql = yield* SqlClient.SqlClient;
		const previous = previousRange(range);
		const key = sql.literal(column[by]);
		const current = yield* sql<
			Totals & { last_at: string }
		>`SELECT ${key} AS key, count(*) AS requests, coalesce(sum(failed), 0) AS failed,
				coalesce(sum(tokens_input + tokens_cached + tokens_cache_write + tokens_output), 0) AS tokens,
				coalesce(sum(tokens_input), 0) AS tokens_input, coalesce(sum(tokens_cached), 0) AS cached,
				coalesce(sum(tokens_cache_write), 0) AS tokens_cache_write,
				coalesce(sum(tokens_output), 0) AS tokens_output, coalesce(sum(tokens_reasoning), 0) AS tokens_reasoning,
				max(timestamp) AS last_at
			FROM requests WHERE timestamp >= ${range.from} AND timestamp < ${range.to}
			GROUP BY ${key} ORDER BY requests DESC`;
		const before = yield* sql<{ key: string; requests: number; tokens: number }>`
			SELECT ${key} AS key, count(*) AS requests,
				coalesce(sum(tokens_input + tokens_cached + tokens_cache_write + tokens_output), 0) AS tokens
			FROM requests WHERE timestamp >= ${previous.from} AND timestamp < ${previous.to}
			GROUP BY ${key}`;
		const models =
			by === "model"
				? []
				: yield* sql<{ key: string; model: string; provider: string; requests: number }>`
			SELECT ${key} AS key, model, provider, count(*) AS requests FROM requests
			WHERE timestamp >= ${range.from} AND timestamp < ${range.to}
			GROUP BY ${key}, model, provider ORDER BY requests DESC`;

		const beforeByKey = new Map(before.map((row) => [row.key, row]));
		const modelsByKey = new Map<
			string,
			Array<{ model: string; provider: string; requests: number }>
		>();
		for (const row of models) modelsByKey.set(row.key, [...(modelsByKey.get(row.key) ?? []), row]);

		return current.map((row): BreakdownRow => {
			const prev = beforeByKey.get(row.key);
			const share = (modelsByKey.get(row.key) ?? []).map((m) => ({
				model: m.model,
				provider: m.provider,
				share: row.requests === 0 ? 0 : m.requests / row.requests,
			}));
			return {
				key: row.key,
				label: labelOf(by, row.key, labels),
				requests: row.requests,
				previousRequests: prev?.requests ?? 0,
				errorRate: row.requests === 0 ? 0 : row.failed / row.requests,
				tokens: row.tokens,
				previousTokens: prev?.tokens ?? 0,
				tokensInput: row.tokens_input,
				cached: row.cached,
				tokensCacheWrite: row.tokens_cache_write,
				tokensOutput: row.tokens_output,
				tokensReasoning: row.tokens_reasoning,
				lastAt: row.last_at,
				share,
			};
		});
	});

const normalizeReason = (reason: string | null): string | null =>
	reason === null
		? null
		: reason
				.replace(/^(?:Get|Head|Post|Put|Patch|Delete) "https?:\/\/[^"]*": /, "")
				.replace(
					/\b((?:read|write) (?:tcp|udp)[46]? )(\d{1,3}(?:\.\d{1,3}){3}|\[[^\]]+\]):\d+->/g,
					"$1$2:*->",
				);

export const failureWindows = (window: Range) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const totals = yield* sql<{ auth_index: string; requests: number; failed: number }>`
			SELECT auth_index, count(*) AS requests, coalesce(sum(failed), 0) AS failed FROM requests
			WHERE timestamp >= ${window.from} AND timestamp < ${window.to} AND auth_index IS NOT NULL
			GROUP BY auth_index`;
		const reasons = yield* sql<{
			auth_index: string;
			status: number | null;
			reason: string | null;
			count: number;
		}>`
			SELECT auth_index, error_status AS status, error_message AS reason, count(*) AS count FROM requests
			WHERE timestamp >= ${window.from} AND timestamp < ${window.to} AND failed = 1
				AND auth_index IS NOT NULL
			GROUP BY auth_index, error_status, error_message`;
		const tally = new Map<
			string,
			{ auth_index: string; status: number | null; reason: string | null; count: number }
		>();
		for (const row of reasons) {
			const reason = normalizeReason(row.reason);
			const id = `${row.auth_index}\u0000${row.status ?? ""}\u0000${reason ?? ""}`;
			const entry = tally.get(id) ?? {
				auth_index: row.auth_index,
				status: row.status,
				reason,
				count: 0,
			};
			entry.count += row.count;
			tally.set(id, entry);
		}
		const top = new Map<string, { status: number | null; reason: string | null }>();
		for (const entry of [...tally.values()].sort((a, b) => b.count - a.count))
			if (!top.has(entry.auth_index)) top.set(entry.auth_index, entry);
		return new Map(
			totals.map((row) => {
				const cause = top.get(row.auth_index);
				return [
					row.auth_index,
					{
						requests: row.requests,
						failed: row.failed,
						status: cause?.status ?? null,
						reason: cause?.reason ?? null,
					},
				] as const;
			}),
		);
	});

export const credentialNames = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const rows = yield* sql<{ name: string; label: string; provider: string; archived: number }>`
		SELECT name, label, provider,
			coalesce(last_seen < (SELECT value FROM collector_state WHERE key = 'last_snapshot_at'), 0) AS archived
		FROM credentials ORDER BY archived, provider, label, name`;
	return rows.map((row) => ({ ...row, archived: row.archived === 1 }));
});

export const sameQuotaWindow = (first: number, second: number) =>
	Math.abs(first - second) <= 10 * 60_000;

export const QUOTA_GAP_MS = 30 * 60_000;

const decodeQuota = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Struct({
			windows: Schema.Array(
				Schema.Struct({
					label: Schema.String,
					usedPercent: Schema.Number,
					resetsAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
				}),
			),
		}),
	),
);

export interface QuotaReading extends QuotaPoint {
	readonly resetsAt: string | null;
	readonly time: number;
}

export const quotaReadings = Effect.fnUntraced(function* (
	credential: string,
	range: Range,
	includePrevious = false,
) {
	const sql = yield* SqlClient.SqlClient;
	const lowerBound = includePrevious
		? sql`observed_at >= coalesce((SELECT max(observed_at) FROM quota_snapshots
				WHERE credential = ${credential} AND observed_at < ${range.from}), ${range.from})`
		: sql`recorded_at >= ${range.from} AND observed_at >= ${range.from}`;
	const rows = yield* sql<{ observed_at: string; quota: string }>`
		SELECT observed_at, quota FROM quota_snapshots
		WHERE credential = ${credential} AND observed_at < ${range.to}
			AND ${lowerBound}
		ORDER BY observed_at, id`;
	const readings = new Map<string, QuotaReading[]>();
	let active = new Set<string>();
	for (const row of rows) {
		const time = Date.parse(row.observed_at);
		const quota = Option.getOrUndefined(decodeQuota(row.quota));
		const labels = new Set<string>();
		for (const { label, usedPercent, resetsAt } of quota?.windows ?? []) {
			if (!Number.isFinite(time) || usedPercent < 0 || usedPercent > 100) continue;
			labels.add(label);
			const points = readings.get(label) ?? [];
			const previous = points.at(-1);
			const end = Date.parse(resetsAt ?? "");
			const previousEnd = Date.parse(previous?.resetsAt ?? "");
			const reset =
				previous !== undefined &&
				((previous.time < previousEnd && time >= previousEnd) ||
					(Number.isFinite(previousEnd) && Number.isFinite(end)
						? !sameQuotaWindow(previousEnd, end)
						: usedPercent < previous.usedPercent));
			const gap = previous && (!active.has(label) || time - previous.time > QUOTA_GAP_MS);
			points.push({
				at: row.observed_at,
				time,
				label,
				usedPercent,
				reset,
				resetsAt: Number.isFinite(end) ? new Date(end).toISOString() : null,
				...(gap ? { gap: true } : {}),
			});
			readings.set(label, points);
		}
		active = labels;
	}
	return { readings, active };
});

export const quotaHistory = Effect.fnUntraced(function* (credential: string, range: Range) {
	const { readings } = yield* quotaReadings(credential, range, true);
	const history: QuotaPoint[] = [];
	for (const points of readings.values()) {
		for (const [index, point] of points.entries()) {
			const { at, label, usedPercent, reset, gap } = point;
			if (
				!reset &&
				!gap &&
				points[index + 1] &&
				!points[index + 1].gap &&
				(points[index - 1]?.at ?? "") >= range.from &&
				usedPercent === points[index - 1]?.usedPercent
			)
				continue;
			history.push({ at, label, usedPercent, reset, ...(gap ? { gap } : {}) });
		}
	}
	return history.sort((a, b) => a.at.localeCompare(b.at));
});
