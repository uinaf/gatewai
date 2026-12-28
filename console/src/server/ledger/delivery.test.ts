import { join } from "node:path";

import { ConfigProvider, Effect, Layer } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { expect, test } from "vite-plus/test";

import { Database } from "#/server/database";
import { popOnce } from "#/server/ledger/collector";
import { readCollectorState } from "#/server/ledger/store";
import { ManagementApi } from "#/server/management/api";
import { tempDir } from "#/server/temp-dir";

const delivery = (index: number) => ({
	request_id: `00000000-0000-7000-8000-${String(index).padStart(12, "0")}`,
	client_hash: "a".repeat(64),
	provider: "test",
	model: "test",
	timestamp: "2026-09-16T15:10:00Z",
});

const fixture = (count: number, storageError = false) => {
	const pending = Array.from({ length: count }, (_, i) => delivery(i));
	const acks: number[] = [];
	const client = HttpClient.make((request) => {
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
