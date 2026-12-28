import { join } from "node:path";

import { ConfigProvider, Effect, Layer } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { expect, onTestFinished, test, vi } from "vite-plus/test";

import { Database } from "#/server/database";
import { health } from "#/server/health";
import { popOnce } from "#/server/ledger/collector";
import { readCollectorState, writeCollectorState } from "#/server/ledger/store";
import { ManagementApi } from "#/server/management/api";
import { tempDir } from "#/server/temp-dir";

const delivery = (index: number) => ({
	request_id: `00000000-0000-7000-8000-${String(index).padStart(12, "0")}`,
	client_hash: "a".repeat(64),
	provider: "test",
	model: "test",
	timestamp: "2026-09-16T15:10:00Z",
});

const fixture = (count: number, storageError = false, fail?: (method: string) => boolean) => {
	const pending = Array.from({ length: count }, (_, i) => delivery(i));
	const acks: number[] = [];
	const client = HttpClient.make((request) => {
		if (fail?.(request.method))
			return Effect.succeed(
				HttpClientResponse.fromWeb(request, new Response(null, { status: 503 })),
			);
		const reply = (value: unknown) =>
			Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(value)));
		if (request.method === "GET")
			return reply({
				records: pending.slice(0, 500),
				storage_error: storageError,
				queue: {
					depth: pending.length,
					oldest_at: pending[0]?.timestamp ?? null,
					lost: 3,
					blocked: false,
				},
			});
		if (request.body._tag !== "Uint8Array") return Effect.die("missing acknowledgement");
		const ids: unknown = JSON.parse(new TextDecoder().decode(request.body.body));
		const expected = pending.slice(0, 500).map((r) => r.request_id);
		expect(ids).toEqual(expected);
		acks.push(expected.length);
		pending.splice(0, expected.length);
		return reply({ acknowledged: true });
	});
	const layer = Layer.merge(
		Database,
		ManagementApi.layerNoDeps.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, client))),
	).pipe(
		Layer.provide(
			ConfigProvider.layer(
				ConfigProvider.fromUnknown({
					GATEWAI_DB_PATH: join(tempDir("delivery-"), "test.sqlite"),
					GATEWAI_MANAGEMENT_KEY: "synthetic",
				}),
			),
		),
	);
	return { layer, pending, acks };
};

test.each(["read", "write", "ack"])(
	"a third batch %s failure keeps the last ACK time and count",
	async (fault) => {
		vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-09-16T15:10:00Z") });
		onTestFinished(() => {
			vi.useRealTimers();
		});
		let reads = 0;
		let posts = 0;
		const { layer, pending, acks } = fixture(1001, false, (method) => {
			if (method === "GET") {
				if (++reads === 3) {
					vi.setSystemTime("2026-09-16T15:10:45Z");
					return fault === "read";
				}
			} else {
				if (++posts === 2) vi.setSystemTime("2026-09-16T15:10:10Z");
				return posts === 3 && fault === "ack";
			}
			return false;
		});
		await Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			if (fault === "write")
				yield* sql`CREATE TRIGGER reject BEFORE INSERT ON requests WHEN NEW.request_id = '00000000-0000-7000-8000-000000001000' BEGIN SELECT raise(abort,'full'); END`;
			expect((yield* Effect.exit(popOnce))._tag).toBe("Failure");
			expect(reads).toBe(3);
			expect(posts).toBe(fault === "ack" ? 3 : 2);
			expect(acks).toEqual([500, 500]);
			expect(pending).toHaveLength(1);
			expect(yield* readCollectorState).toMatchObject({
				lastPopAt: "2026-09-16T15:10:10.000Z",
				lastPopCount: 1000,
				rowsWritten: fault === "ack" ? 1001 : 1000,
			});
			expect((yield* health).collector?.lagSeconds).toBe(35);
			yield* sql`DROP TRIGGER IF EXISTS reject`;
			expect(yield* popOnce).toEqual({ popped: 1, written: fault === "ack" ? 0 : 1 });
			expect((yield* readCollectorState).rowsWritten).toBe(1001);
		}).pipe(Effect.provide(layer), Effect.runPromise);
	},
);

test("a blocked queue keeps its status while the ledger and health report the newest error", async () => {
	vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-09-16T15:10:00Z") });
	onTestFinished(() => {
		vi.useRealTimers();
	});
	const { layer, pending } = fixture(2, true);
	pending[1]!.timestamp = "invalid";
	await Effect.gen(function* () {
		yield* writeCollectorState({
			"error:snapshot": "old",
			"error_at:snapshot": "2026-09-16T15:09:00.000Z",
		});
		expect((yield* Effect.exit(popOnce))._tag).toBe("Failure");
		const at = "2026-09-16T15:11:00.000Z";
		yield* writeCollectorState({ "error:pop": "unreachable", "error_at:pop": at });
		expect(yield* readCollectorState).toMatchObject({
			blocked: true,
			lastError: "pop: unreachable",
			lastErrorAt: at,
		});
		expect((yield* health).collector?.lastError).toBe("pop: unreachable");
		vi.setSystemTime("2026-09-16T15:12:00Z");
		expect((yield* Effect.exit(popOnce))._tag).toBe("Failure");
		expect(yield* readCollectorState).toMatchObject({
			lastPopAt: null,
			lastError: "usage batch blocked: invalid records retained on gateway",
			lastErrorAt: "2026-09-16T15:12:00.000Z",
		});
		pending[1]!.timestamp = delivery(1).timestamp;
		yield* popOnce;
		expect((yield* health).collector).toMatchObject({ blocked: false, lastError: "snapshot: old" });
		yield* writeCollectorState({ "error:snapshot": null, "error_at:snapshot": null });
		expect((yield* health).collector?.lastError).toBe("gateway usage storage failed");
	}).pipe(Effect.provide(layer), Effect.runPromise);
});

test("a rejected SQLite transaction keeps every delivery for the next poll", async () => {
	const { layer, acks, pending } = fixture(2);
	await Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`CREATE TRIGGER reject BEFORE INSERT ON requests BEGIN SELECT raise(abort,'full'); END`;
		expect((yield* Effect.exit(popOnce))._tag).toBe("Failure");
		expect(acks).toEqual([]);
		expect(pending).toHaveLength(2);
		expect((yield* readCollectorState).queue).toMatchObject({ depth: 2, lost: 3 });
		expect(yield* sql`SELECT count(*) AS n FROM usage_receipts`).toEqual([{ n: 0 }]);
		yield* sql`DROP TRIGGER reject`;
		yield* popOnce;
		expect(acks).toEqual([2]);
		yield* popOnce;
		expect((yield* readCollectorState).queue).toEqual({ depth: 0, lost: 3, oldestSeconds: null });
		expect(acks).toEqual([2]);
	}).pipe(Effect.provide(layer), Effect.runPromise);
});

test.each([false, true])(
	"a malformed timestamp blocks delivery and preserves storage_error=%s",
	async (storageError) => {
		const { layer, pending, acks } = fixture(2, storageError);
		pending[1]!.timestamp = "invalid";
		await Effect.gen(function* () {
			expect((yield* Effect.exit(popOnce))._tag).toBe("Failure");
			expect(acks).toEqual([]);
			expect(yield* readCollectorState).toMatchObject({
				blocked: true,
				storageError,
				queue: { depth: 2, lost: 3 },
			});
			pending[1]!.timestamp = delivery(1).timestamp;
			yield* popOnce;
			expect((yield* readCollectorState).blocked).toBe(false);
			expect(acks).toEqual([2]);
		}).pipe(Effect.provide(layer), Effect.runPromise);
	},
);

test("normal delivery and a backlog produce one receipt per request", async () => {
	for (const count of [1, 10_000]) {
		const { layer, pending, acks } = fixture(count);
		await Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const start = performance.now();
			let polls = 0;
			while (pending.length && polls < 20) {
				expect((yield* popOnce).popped).toBe(Math.min(count, 2000));
				polls++;
			}
			const elapsed = performance.now() - start;
			if (process.env.GATEWAI_QUEUE_BENCH)
				yield* Effect.logInfo(`${count} records: ${elapsed.toFixed(2)} ms, ${polls} polls`);
			expect(pending).toHaveLength(0);
			expect(polls).toBe(Math.ceil(count / 2000));
			expect(acks).toHaveLength(Math.ceil(count / 500));
			expect(
				yield* sql`SELECT count(*) AS n FROM requests JOIN usage_receipts ON request_id=id`,
			).toEqual([{ n: count }]);
		}).pipe(Effect.provide(layer), Effect.runPromise);
	}
});
