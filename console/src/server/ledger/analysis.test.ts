import { ConfigProvider, Effect, Layer, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vite-plus/test";

import { QuotaAnalysis } from "#/domain/analysis";
import { Database } from "#/server/database";
import { quotaAnalysis } from "#/server/ledger/analysis";
import { quotaHistory } from "#/server/ledger/queries";

const run = <A, E>(program: Effect.Effect<A, E, SqlClient.SqlClient>) =>
	program.pipe(
		Effect.provide(
			Database.pipe(
				Layer.provide(
					ConfigProvider.layer(ConfigProvider.fromUnknown({ GATEWAI_DB_PATH: ":memory:" })),
				),
			),
		),
		Effect.runPromise,
	);
const origin = Date.parse("2026-10-24T21:00:00Z");
const at = (hours: number) => new Date(origin + hours * 3_600_000).toISOString();
const limit = (usedPercent: number, resetsAt: string | null, label = "weekly") => ({
	label,
	usedPercent,
	resetsAt,
});
const sample = (hour: number, windows: ReturnType<typeof limit>[], credential = "a") => ({
	credential,
	observed_at: at(hour),
	recorded_at: at(hour),
	quota: JSON.stringify({ windows }),
});
const record = Effect.fnUntraced(function* (rows: ReturnType<typeof sample>[]) {
	const sql = yield* SqlClient.SqlClient;
	const [first, ...rest] = rows;
	if (first) yield* sql`INSERT INTO quota_snapshots ${sql.insert([first, ...rest])}`;
});

test("provider heartbeats without proxy traffic distinguish flat limits, drain, missing resets and stale readings", async () => {
	const result = await run(
		Effect.gen(function* () {
			yield* record(
				Array.from({ length: 49 }, (_, i) =>
					sample(i / 2, [
						limit(10 + i, at(168)),
						limit(60, at(168), "weekly fable"),
						limit(90, null, "other"),
					]),
				),
			);
			yield* record([sample(24, [limit(100, at(25), "5-hour")], "b")]);
			return {
				current: yield* quotaAnalysis("a", at(24)),
				stale: yield* quotaAnalysis("a", at(25)),
				other: yield* quotaAnalysis("b", at(24)),
			};
		}),
	);
	expect(Schema.decodeUnknownSync(QuotaAnalysis)(result.current)).toEqual(result.current);
	expect(result.current.weekly).toEqual({
		left: 42,
		burned: 48,
		observedAt: at(24),
		resetsAt: at(168),
	});
	expect(result.current.forecasts).toEqual([
		{ label: "weekly", etaAt: at(45), confidence: "ok", observedAt: at(24), resetsAt: at(168) },
		{ label: "weekly fable", etaAt: null, confidence: "ok", observedAt: at(24), resetsAt: at(168) },
	]);
	expect(result.stale.forecasts).toEqual([]);
	expect(result.stale.weekly).toMatchObject({ left: 42, observedAt: at(24) });
	expect(result.other).toEqual({
		cycles: [],
		forecasts: [
			{ label: "5-hour", etaAt: at(24), confidence: "ok", observedAt: at(24), resetsAt: at(25) },
		],
	});
});

test("two provider resets separate complete, interrupted and current weeks across UTC offsets", async () => {
	const result = await run(
		Effect.gen(function* () {
			const rows = [];
			for (let hour = 0; hour <= 337; hour += 0.5) {
				if (hour === 200) continue;
				const reset = hour < 168 ? at(168) : hour < 336 ? at(336) : at(504);
				const used = hour < 168 ? 75 : hour < 336 ? 80 : 5;
				rows.push(sample(hour, [limit(used, hour === 0 ? "2026-11-01T00:00:00+03:00" : reset)]));
			}
			yield* record(rows);
			return {
				analysis: yield* quotaAnalysis("a", at(337)),
				points: yield* quotaHistory("a", { from: at(0), to: at(338) }),
			};
		}),
	);
	expect(result.analysis.cycles).toEqual([
		{ label: "weekly", from: at(336), to: at(504), usedPercent: 5, complete: false },
		{ label: "weekly", from: at(168), to: at(336), usedPercent: 80, complete: false },
		{ label: "weekly", from: at(0), to: at(168), usedPercent: 75, complete: true },
	]);
	expect(result.analysis.weekly).toMatchObject({ left: 95, burned: 5 });
	expect(result.analysis.forecasts).toEqual([]);
	expect(result.points.filter((p) => p.reset).map((p) => p.at)).toEqual([at(168), at(336)]);
	expect(result.points.filter((p) => p.gap).map((p) => p.at)).toEqual([at(200.5)]);
});

test("early reset, disappearing window and gap restart forecasts even when usage stays level", async () => {
	const result = await run(
		Effect.gen(function* () {
			yield* record([
				sample(0, [limit(90, at(168))]),
				sample(0.5, [limit(5, at(168.5))]),
				sample(1, []),
				sample(1.5, [limit(5, at(168.5))]),
				sample(25, [limit(70, at(168.5))]),
			]);
			return {
				missing: yield* quotaAnalysis("a", at(1)),
				after: yield* quotaAnalysis("a", at(25)),
				points: yield* quotaHistory("a", { from: at(0), to: at(26) }),
			};
		}),
	);
	expect(result.missing.weekly).toBeUndefined();
	expect(result.after.cycles[1]).toMatchObject({ to: at(0.5), usedPercent: 90, complete: false });
	expect(result.after.forecasts).toEqual([]);
	expect(result.after.weekly).toMatchObject({ left: 30, burned: 65 });
	expect(result.points.filter((p) => p.gap).map((p) => p.at)).toEqual([at(1.5), at(25)]);
});

test("reset clock drift and partial replenishment keep the provider week intact", async () => {
	const result = await run(
		Effect.gen(function* () {
			yield* record([
				sample(0, [limit(53, at(168))]),
				sample(0.5, [limit(53, at(168 + 5 / 3600))]),
				sample(1, [limit(54, at(168 + 305 / 3600))]),
				sample(1.5, [limit(52, at(168 + 305 / 3600))]),
				sample(2, [limit(52, at(168))]),
				sample(2.5, [limit(52, at(170))]),
			]);
			return {
				analysis: yield* quotaAnalysis("a", at(2.5)),
				points: yield* quotaHistory("a", { from: at(0), to: at(3) }),
			};
		}),
	);
	expect(result.points.filter((p) => p.reset).map((p) => p.at)).toEqual([at(2.5)]);
	expect(result.analysis.cycles).toHaveLength(2);
	expect(result.analysis.cycles[1]).toMatchObject({ usedPercent: 52, complete: false });
});

test("burn counts both sides of a reset and waits for a full day of readings", async () => {
	const result = await run(
		Effect.gen(function* () {
			yield* record([
				sample(0, [limit(60, at(20))]),
				sample(12, [limit(80, at(20))]),
				sample(21, [limit(4, at(188))]),
				sample(24, [limit(10, at(188))]),
			]);
			return {
				early: yield* quotaAnalysis("a", at(12)),
				full: yield* quotaAnalysis("a", at(24)),
			};
		}),
	);
	expect(result.early.weekly).toMatchObject({ left: 20, burned: null });
	expect(result.full.weekly).toMatchObject({ left: 90, burned: 30 });
});
