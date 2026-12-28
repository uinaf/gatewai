import { ConfigProvider, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";

import { Database } from "#/server/database";
import { tempDir } from "#/server/temp-dir";
import { alertsView } from "#/server/views/alerts";

test("a removed account's last reading does not stand for the rule", async () => {
	const file = join(tempDir("alerts-view-"), "alerts.json");
	const rule = { id: "low", kind: "remaining", window: "weekly", remainingBelow: 10 };
	writeFileSync(file, JSON.stringify({ rules: [rule] }));
	const seen = "2026-09-25T12:00:00.000Z";
	const result = await Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`INSERT INTO collector_state ${sql.insert({ key: "last_snapshot_at", value: seen })}`;
		for (const [name, percent, lastSeen] of [
			["live", 58, seen],
			["gone", 49, "2026-09-20T12:00:00.000Z"],
			["unlinked", 40, "2026-09-20T12:00:00.000Z"],
		] as const) {
			yield* sql`INSERT INTO credentials ${sql.insert({
				name,
				label: name,
				provider: "claude",
				auth_index: name,
				first_seen: "2026-09-01T12:00:00.000Z",
				last_seen: lastSeen,
			})}`;
			yield* sql`INSERT INTO alert_state ${sql.insert({
				rule_id: "low",
				subject: `claude:${name}`,
				firing: 0,
				since: lastSeen,
				last_fired: null,
				detail: `weekly remaining ${percent}% on ${name}`,
				credential: name === "unlinked" ? null : name,
				reading: JSON.stringify({ _tag: "Remaining", percent }),
			})}`;
		}
		return yield* alertsView(1, null);
	}).pipe(
		Effect.provide(
			Database.pipe(
				Layer.provideMerge(
					ConfigProvider.layer(
						ConfigProvider.fromUnknown({ GATEWAI_DB_PATH: ":memory:", GATEWAI_ALERTS_FILE: file }),
					),
				),
			),
		),
		Effect.runPromise,
	);
	expect(result.rules[0]?.clear.map((row) => row.reading)).toEqual([
		{ _tag: "Remaining", percent: 58 },
	]);
});
