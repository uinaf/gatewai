import { isMainWindow, windowKind } from "#/domain/windows";
import { Effect } from "effect";

import type { QuotaAnalysis } from "#/domain/analysis";
import { QUOTA_GAP_MS, type QuotaReading, quotaReadings } from "#/server/ledger/queries";
import { estimateRunway } from "#/server/ledger/runway";

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;

type Cycle = QuotaAnalysis["cycles"][number];

const weeklyCycles = (points: readonly QuotaReading[], now: number): Cycle[] => {
	const cycles: Cycle[] = [];
	let start = 0;
	let interrupted = false;
	for (const [index, point] of points.entries()) {
		if (index > start && point.gap) interrupted = true;
		const next = points[index + 1];
		if (next && !next.reset) continue;
		const first = points[start];
		const end = Date.parse(point.resetsAt ?? "");
		const early = next && next.time < end;
		const known = Number.isFinite(end) && point.time < end;
		const to = early ? next.time : known ? end : point.time;
		const coveredStart = known && Math.abs(first.time - (end - WEEK_MS)) <= QUOTA_GAP_MS;
		const from = coveredStart ? end - WEEK_MS : first.time;
		cycles.push({
			label: point.label,
			from: new Date(from).toISOString(),
			to: new Date(to).toISOString(),
			usedPercent: point.usedPercent,
			complete:
				!early && !interrupted && end <= now && coveredStart && end - point.time <= QUOTA_GAP_MS,
		});
		start = index + 1;
		interrupted = false;
	}
	return cycles;
};

const burnedPerDay = (points: readonly QuotaReading[], last: QuotaReading) => {
	const start = points.findLastIndex((point) => point.time <= last.time - DAY_MS);
	if (start === -1) return null;
	return points
		.slice(start + 1)
		.reduce(
			(sum, point, index) =>
				sum +
				(point.reset
					? point.usedPercent
					: Math.max(0, point.usedPercent - points[start + index].usedPercent)),
			0,
		);
};

const weeklyBalance = (points: readonly QuotaReading[], last: QuotaReading) => ({
	left: 100 - last.usedPercent,
	resetsAt: last.resetsAt,
	observedAt: last.at,
	burned: burnedPerDay(points, last),
});

export const quotaAnalysis = Effect.fn("quotaAnalysis")(function* (
	name: string,
	now: string,
	scope: "current" | "cycles" = "cycles",
) {
	const time = Date.parse(now);
	const lookback = scope === "current" ? 2 * DAY_MS : 5 * WEEK_MS;
	const from = new Date(time - lookback).toISOString();
	const { readings, active } = yield* quotaReadings(name, {
		from,
		to: new Date(time + 1).toISOString(),
	});
	const forecasts: QuotaAnalysis["forecasts"][number][] = [];
	const cycles: Cycle[] = [];
	let weekly: QuotaAnalysis["weekly"];
	for (const [label, points] of readings) {
		const last = points.at(-1);
		if (!last) continue;
		if (scope === "cycles" && windowKind(label) === "weekly") {
			cycles.push(...weeklyCycles(points, time));
		}
		if (!active.has(label) || (last.resetsAt && Date.parse(last.resetsAt) <= time)) continue;
		if (isMainWindow(label) && windowKind(label) === "weekly") weekly = weeklyBalance(points, last);
		if (time - last.time > QUOTA_GAP_MS) continue;
		if (!last.resetsAt) continue;
		const runway = estimateRunway(points, now, last.resetsAt);
		if (runway)
			forecasts.push({
				label,
				etaAt: runway.etaAt,
				confidence: runway.confidence,
				observedAt: last.at,
				resetsAt: last.resetsAt,
			});
	}
	cycles.sort((a, b) => b.from.localeCompare(a.from));
	const result: QuotaAnalysis = { ...(weekly ? { weekly } : {}), forecasts, cycles };
	return result;
});
