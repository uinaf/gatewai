import { join } from "node:path";

import { ConfigProvider, Effect, Layer, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vite-plus/test";

import { Database } from "#/server/database";
import { ClientLabels } from "#/server/ledger/clients";
import { breakdown, credentialNames, failureWindows, quotaHistory } from "#/server/ledger/queries";
import {
	insertRequests,
	pruneRequests,
	recordQuotaSnapshot,
	type RequestRow,
	rollupSince,
	upsertCredentials,
	writeCollectorState,
} from "#/server/ledger/store";
import { type Credential, poolsOf } from "#/server/management/credential";
import authFiles from "#/server/management/fixtures/auth-files.json";
import { AuthFiles } from "#/server/management/schema";
import { tempDir } from "#/server/temp-dir";

const layer = () =>
	Database.pipe(
		Layer.provide(
			ConfigProvider.layer(
				ConfigProvider.fromUnknown({
					GATEWAI_DB_PATH: join(tempDir("gatewai-queries-"), "q.sqlite"),
				}),
			),
		),
	);
const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
	effect.pipe(Effect.provide(layer()), Effect.runPromise);

const row = (
	overrides: Partial<RequestRow> & { request_id: string; timestamp: string },
): RequestRow => ({
	client_hash: "a".repeat(64),
	provider: "claude",
	model: "claude-fable-5-1",
	auth_index: "cred-a",
	source: null,
	stream: 1,
	failed: 0,
	error_status: null,
	error_message: null,
	tokens_input: 10,
	tokens_cached: 100,
	tokens_cache_write: 0,
	tokens_output: 5,
	tokens_reasoning: 0,
	reasoning_effort: null,
	service_tier: null,
	user_agent: null,
	raw: "{}",
	received_at: "2026-09-16T00:00:00.000Z",
	...overrides,
});

const range = { from: "2026-09-15T00:00:00.000Z", to: "2026-09-16T00:00:00.000Z" };
const NOW = Date.parse("2026-09-16T12:00:00.000Z");
const LATER = Date.parse("2027-01-01T00:00:00.000Z");
const codex = poolsOf(Schema.decodeUnknownSync(AuthFiles)(authFiles)).credentials.find(
	(credential) => credential.provider === "codex",
);
if (!codex) throw new Error("fixture missing codex");

test("breakdown aggregates the range and compares with the one before", async () => {
	const rows = [
		row({ request_id: "1", timestamp: "2026-09-15T01:00:00.000Z" }),
		row({ request_id: "2", timestamp: "2026-09-15T02:00:00.000Z", failed: 1 }),
		row({
			request_id: "3",
			timestamp: "2026-09-15T03:00:00.000Z",
			model: "gpt-6-astra",
			provider: "codex",
		}),
		row({
			request_id: "4",
			timestamp: "2026-09-15T04:00:00.000Z",
			client_hash: "b".repeat(64),
		}),
		row({ request_id: "prev", timestamp: "2026-09-14T04:00:00.000Z" }),
		row({ request_id: "out", timestamp: "2026-09-16T04:00:00.000Z" }),
	];
	const result = await run(
		Effect.gen(function* () {
			yield* insertRequests(rows, ClientLabels.empty());
			const byClient = yield* breakdown(
				"client",
				range,
				new Map([["a".repeat(64), "macbook"]]),
				NOW,
			);
			const byModel = yield* breakdown("model", range, new Map(), NOW);
			return { byClient, byModel };
		}),
	);
	const macbook = result.byClient[0];
	expect(macbook).toMatchObject({
		label: "macbook",
		requests: 3,
		previousRequests: 1,
		cached: 300,
	});
	expect(macbook?.errorRate).toBeCloseTo(1 / 3);
	expect(macbook?.lastAt).toBe("2026-09-15T03:00:00.000Z");
	expect(macbook).toMatchObject({
		tokensInput: 30,
		tokensOutput: 15,
		tokensReasoning: 0,
		tokensCacheWrite: 0,
	});
	expect(macbook?.share.map((s) => [s.model, s.share])).toEqual([
		["claude-fable-5-1", 2 / 3],
		["gpt-6-astra", 1 / 3],
	]);
	expect(result.byClient[1]?.label).toBe("b".repeat(16));
	expect(result.byModel.map((r) => r.key)).toEqual(["claude-fable-5-1", "gpt-6-astra"]);
});

test("quota history marks drops as resets and includes the point before the range", async () => {
	const credential = (usedPercent: number, observedAt: string): Credential => ({
		...codex,
		name: "codex-a",
		quota: {
			...codex.quota,
			observedAt,
			windows: [{ label: "weekly", usedPercent, resetsAt: null, status: "allowed" }],
			plan: "pro",
		},
	});
	const points = await run(
		Effect.gen(function* () {
			yield* recordQuotaSnapshot(credential(40, "2026-09-14T12:00:00.000Z"), "x");
			yield* recordQuotaSnapshot(credential(70, "2026-09-15T06:00:00.000Z"), "x");
			yield* recordQuotaSnapshot(credential(0, "2026-09-15T12:00:00.000Z"), "x");
			yield* recordQuotaSnapshot(credential(20, "2026-09-15T18:00:00.000Z"), "x");
			return yield* quotaHistory("codex-a", range);
		}),
	);
	expect(points.map((p) => [p.usedPercent, p.reset])).toEqual([
		[40, false],
		[70, false],
		[0, true],
		[20, false],
	]);
	const repeated = await run(
		Effect.gen(function* () {
			yield* recordQuotaSnapshot(credential(40, "2026-09-15T06:00:00.000Z"), "x");
			yield* recordQuotaSnapshot(
				{
					...credential(40, "2026-09-15T06:10:00.000Z"),
					quota: { ...credential(40, "2026-09-15T06:10:00.000Z").quota, plan: "team" },
				},
				"x",
			);
			return yield* quotaHistory("codex-a", range);
		}),
	);
	expect(repeated.map((point) => point.at)).toEqual([
		"2026-09-15T06:00:00.000Z",
		"2026-09-15T06:10:00.000Z",
	]);
});

test("only accounts missing from the last successful poll are archived", async () => {
	const accounts = await run(
		Effect.gen(function* () {
			yield* upsertCredentials(
				[
					{ ...codex, name: "a" },
					{ ...codex, name: "b" },
				],
				range.from,
			);
			yield* writeCollectorState({ last_snapshot_at: range.from });
			yield* upsertCredentials([{ ...codex, name: "b" }], range.to);
			const partial = yield* credentialNames;
			yield* writeCollectorState({ last_snapshot_at: range.to });
			return { partial, complete: yield* credentialNames };
		}),
	);
	expect(accounts.partial.filter((c) => c.archived)).toEqual([]);
	expect(accounts.complete.filter((c) => c.archived).map((c) => c.name)).toEqual(["a"]);
});

test("ranges older than raw retention read the rollups", async () => {
	const old = { from: "2026-05-01T00:00:00.000Z", to: "2026-05-02T00:00:00.000Z" };
	const now = Date.parse("2026-09-16T00:00:00.000Z");
	const result = await run(
		Effect.gen(function* () {
			yield* insertRequests(
				[
					row({ request_id: "o1", timestamp: "2026-05-01T01:00:00.000Z" }),
					row({ request_id: "o2", timestamp: "2026-05-01T01:30:00.000Z", failed: 1 }),
				],
				ClientLabels.empty(),
			);
			yield* rollupSince("2026-05-01T00:00:00.000Z");
			yield* pruneRequests(new Date(now).toISOString());
			const rows = yield* breakdown("model", old, new Map(), now);
			return { rows };
		}),
	);
	expect(result.rows[0]).toMatchObject({
		key: "claude-fable-5-1",
		requests: 2,
	});
});

test("a range reaching back past raw retention counts every request once, including ones not rolled up yet", async () => {
	const long = { from: "2026-05-01T00:00:00.000Z", to: "2026-09-16T12:00:00.000Z" };
	const result = await run(
		Effect.gen(function* () {
			yield* insertRequests(
				[
					row({ request_id: "old", timestamp: "2026-05-01T01:00:00.000Z" }),
					row({ request_id: "pruned", timestamp: "2026-06-18T11:30:00.000Z" }),
					row({ request_id: "kept", timestamp: "2026-06-18T12:30:00.000Z" }),
					row({ request_id: "rolled", timestamp: "2026-09-16T10:00:00.000Z" }),
				],
				ClientLabels.empty(),
			);
			yield* rollupSince("2026-05-01T00:00:00.000Z");
			yield* pruneRequests(new Date(NOW).toISOString());
			yield* insertRequests(
				[row({ request_id: "tail", timestamp: "2026-09-16T11:30:00.000Z", failed: 1 })],
				ClientLabels.empty(),
			);
			const rows = yield* breakdown("model", long, new Map(), NOW);
			return { rows };
		}),
	);
	expect(result.rows.map((r) => [r.key, r.requests, r.errorRate])).toEqual([
		["claude-fable-5-1", 5, 0.2],
	]);
});

test("the raw-only dimensions group by reasoning effort, tier, and agent; rollups return nothing", async () => {
	const rows = [
		row({
			request_id: "e1",
			timestamp: "2026-09-15T01:00:00.000Z",
			reasoning_effort: "high",
			user_agent: "agent-a",
		}),
		row({
			request_id: "e2",
			timestamp: "2026-09-15T02:00:00.000Z",
			reasoning_effort: "high",
			user_agent: "agent-a",
		}),
		row({
			request_id: "e3",
			timestamp: "2026-09-15T03:00:00.000Z",
			reasoning_effort: "medium",
			user_agent: "agent-b",
		}),
		row({ request_id: "e4", timestamp: "2026-09-15T04:00:00.000Z", service_tier: "priority" }),
	];
	const result = await run(
		Effect.gen(function* () {
			yield* insertRequests(rows, ClientLabels.empty());
			const byEffort = yield* breakdown("effort", range, new Map(), NOW);
			const byTier = yield* breakdown("tier", range, new Map(), NOW);
			const byAgent = yield* breakdown("agent", range, new Map(), NOW);
			const rolled = yield* breakdown("effort", range, new Map(), LATER);
			return { byEffort, byTier, byAgent, rolled };
		}),
	);
	const sorted = (rows: ReadonlyArray<{ label: string; requests: number }>) =>
		rows.map((r) => [r.label, r.requests] as const).sort((a, b) => a[0].localeCompare(b[0]));
	expect(sorted(result.byEffort)).toEqual([
		["—", 1],
		["high", 2],
		["medium", 1],
	]);
	expect(sorted(result.byTier)).toEqual([
		["—", 3],
		["priority", 1],
	]);
	expect(sorted(result.byAgent)).toEqual([
		["—", 1],
		["agent-a", 2],
		["agent-b", 1],
	]);
	expect(result.rolled).toEqual([]);
});

test("failure causes fold reasons that differ only by request URL or source port", async () => {
	const failed = (id: string, message: string) =>
		row({
			request_id: id,
			timestamp: "2026-09-15T01:00:00.000Z",
			failed: 1,
			error_status: 500,
			error_message: message,
		});
	const dns = (port: number) =>
		`Post "https://api.anthropic.com/v1/messages?beta=true": dial tcp: read udp 127.0.0.1:${port}->127.0.0.11:53: i/o timeout`;
	const result = await run(
		Effect.gen(function* () {
			yield* insertRequests(
				[failed("a", "another cause"), failed("b", dns(38522)), failed("c", dns(54170))],
				ClientLabels.empty(),
			);
			return yield* failureWindows(range);
		}),
	);
	expect(result.get("cred-a")).toEqual({
		requests: 3,
		failed: 3,
		status: 500,
		reason: "dial tcp: read udp 127.0.0.1:*->127.0.0.11:53: i/o timeout",
	});
});
