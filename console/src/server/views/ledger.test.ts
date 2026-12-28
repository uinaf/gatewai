import { ConfigProvider, Effect, Layer, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vite-plus/test";

import { LedgerView } from "#/domain/views";
import { Database } from "#/server/database";
import { ledgerView } from "#/server/views/ledger";

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

const setup = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const seen = hoursAgo(0);
	for (const name of ["live", "gone"])
		yield* sql`INSERT INTO credentials ${sql.insert({
			name,
			label: name,
			provider: "codex",
			auth_index: name,
			first_seen: hoursAgo(300),
			last_seen: name === "live" ? seen : hoursAgo(200),
		})}`;
	yield* sql`INSERT INTO collector_state ${sql.insert({ key: "last_snapshot_at", value: seen })}`;
	for (const [hours, usedPercent] of [
		[25, 10],
		[12, 30],
		[0.1, 45],
	])
		yield* sql`INSERT INTO quota_snapshots ${sql.insert({
			credential: "live",
			observed_at: hoursAgo(hours),
			recorded_at: hoursAgo(hours),
			quota: JSON.stringify({
				windows: [
					{ label: "weekly", usedPercent, resetsAt: hoursAgo(-72) },
					{ label: "weekly fable", usedPercent: 99, resetsAt: hoursAgo(-72) },
				],
			}),
		})}`;
});

const view = (credential?: string) =>
	setup.pipe(
		Effect.andThen(ledgerView({ preset: "24h", ...(credential ? { credential } : {}) }, null)),
		Effect.provide(
			Database.pipe(
				Layer.provideMerge(
					ConfigProvider.layer(ConfigProvider.fromUnknown({ GATEWAI_DB_PATH: ":memory:" })),
				),
			),
		),
		Effect.runPromise,
	);

test("every live account carries its own weekly history and burn", async () => {
	const result = await view();
	expect(Schema.decodeUnknownSync(LedgerView)(result)).toEqual(result);
	expect(result.accounts.map((account) => account.name)).toEqual(["live"]);
	expect(result.accounts[0]?.weekly).toMatchObject({ left: 55, burned: 35 });
	expect(result.accounts[0]?.history.map((point) => point.usedPercent)).toEqual([10, 30, 45]);
	expect(result.archived.map((account) => account.name)).toEqual(["gone"]);
	expect(result.selected).toBeNull();
});

test("a chosen account is read over the chosen range, archived or not", async () => {
	const live = await view("live");
	expect(
		Date.parse(live.selected?.range.to ?? "") - Date.parse(live.selected?.range.from ?? ""),
	).toBe(86_400_000);
	expect(live.selected?.cycles.length).toBeGreaterThan(0);
	expect((await view("gone")).selected).toMatchObject({ name: "gone", history: [] });
	expect((await view("unknown")).selected).toBeNull();
});
