import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { ConfigProvider, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vite-plus/test";

import { migrations } from "#/db/migrations";
import { Database, makeDatabase } from "#/server/database";
import { health } from "#/server/health";
import { tempDir } from "#/server/temp-dir";

const configured = <A, E, R>(layer: Layer.Layer<A, E, R>, path: string) =>
	layer.pipe(
		Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ GATEWAI_DB_PATH: path }))),
	);

test("the database opens in WAL mode and health reports it reachable", async () => {
	const dir = tempDir("gatewai-console-");
	const result = await Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const mode = yield* sql<{ journal_mode: string }>`pragma journal_mode`;
		const report = yield* health;
		return { mode, report };
	}).pipe(Effect.provide(configured(Database, join(dir, "test.sqlite"))), Effect.runPromise);

	expect(result.mode).toEqual([{ journal_mode: "wal" }]);
	expect(result.report).toMatchObject({ ok: true, db: "reachable" });
});

test("a failing migration rolls back and leaves no partial schema", async () => {
	const path = join(tempDir("gatewai-console-migration-"), "test.sqlite");
	const broken = makeDatabase({
		"0001_broken": Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			yield* sql`CREATE TABLE partial (id integer)`;
			yield* sql`CREATE TABLE partial (id integer)`;
		}),
	});

	const exit = await Effect.void.pipe(
		Effect.provide(configured(broken, path)),
		Effect.exit,
		Effect.runPromise,
	);
	expect(exit._tag).toBe("Failure");

	const sqlite = new DatabaseSync(path);
	const tables = sqlite
		.prepare("select name from sqlite_master where type = 'table' and name = 'partial'")
		.all();
	const records = sqlite.prepare("select count(*) as n from effect_sql_migrations").get() as {
		n: number;
	};
	sqlite.close();
	expect(tables).toEqual([]);
	expect(records.n).toBe(0);
});

test("rows written before typed readings get one from their stored detail", async () => {
	const path = join(tempDir("gatewai-console-backfill-"), "test.sqlite");
	const { "0011_backfill_alert_reading": backfill, ...before } = migrations;
	const legacy = {
		gone: "subject no longer reported",
		awaiting: "weekly reset, awaiting a fresh reading on personal",
		low: "weekly remaining 64% on personal",
		idle: "0 of 0 failed in 15m on personal",
		calm: "personal not cooling",
		healthy: "personal active",
		stalled: "last pop 2026-12-21 08:44z",
	};
	await Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		for (const [subject, detail] of Object.entries(legacy)) {
			yield* sql`INSERT INTO alert_state ${sql.insert({ rule_id: "r", subject, firing: 0, detail })}`;
		}
	}).pipe(Effect.provide(configured(makeDatabase(before), path)), Effect.runPromise);
	expect(backfill).toBeDefined();

	const readings = await Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const rows = yield* sql<{ subject: string; reading: string }>`
			SELECT subject, reading FROM alert_state`;
		return Object.fromEntries(rows.map((row) => [row.subject, JSON.parse(row.reading)]));
	}).pipe(Effect.provide(configured(makeDatabase(migrations), path)), Effect.runPromise);

	expect(readings).toEqual({
		gone: { _tag: "Pending" },
		awaiting: { _tag: "Pending" },
		low: { _tag: "Remaining", percent: 64 },
		idle: { _tag: "Requests", requests: 0, failed: 0 },
		calm: { _tag: "Cooling", cooling: false },
		healthy: { _tag: "Health", active: true },
		stalled: { _tag: "Text" },
	});
});
