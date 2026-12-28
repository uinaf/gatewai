import { windowKind } from "#/domain/windows";
import type { QuotaPoint } from "#/server/ledger/queries";

interface Runway {
	readonly etaAt: string | null;
	readonly ratePerHour: number;
	readonly confidence: "low" | "ok";
}

const HOUR_MS = 3_600_000;
const RATE_WINDOW_MS = 24 * HOUR_MS;
const MIN_SPAN_MS = 2 * HOUR_MS;

export const estimateRunway = (
	points: ReadonlyArray<QuotaPoint>,
	now: string,
	resetsAt: string | null,
): Runway | null => {
	const nowMs = Date.parse(now);
	const end = Date.parse(resetsAt ?? "");
	const last = points.at(-1);
	if (!last || !(end > nowMs) || Date.parse(last.at) > nowMs) return null;
	if (last.usedPercent >= 100) return { etaAt: last.at, ratePerHour: 0, confidence: "ok" };
	const start = points.findLastIndex(
		(point, index) =>
			point.reset ||
			point.gap ||
			(index > 0 && point.usedPercent < points[index - 1].usedPercent) ||
			Date.parse(point.at) <= nowMs - RATE_WINDOW_MS,
	);
	const segment = points.slice(Math.max(0, start));
	const first = segment[0];
	const firstMs = Date.parse(first.at);
	const span = Date.parse(last.at) - firstMs;
	if (span < MIN_SPAN_MS) return null;
	const used = last.usedPercent - first.usedPercent;
	if (used < 0) return null;
	const ratePerHour = (used * HOUR_MS) / Math.min(nowMs - firstMs, RATE_WINDOW_MS);
	const etaMs =
		ratePerHour === 0 ? Infinity : nowMs + ((100 - last.usedPercent) / ratePerHour) * HOUR_MS;
	const confidenceSpan = windowKind(last.label) === "session" ? MIN_SPAN_MS : 6 * HOUR_MS;
	const rises = segment.filter(
		(point, index) => index > 0 && point.usedPercent > segment[index - 1].usedPercent,
	);
	return {
		etaAt: etaMs < end ? new Date(etaMs).toISOString() : null,
		ratePerHour,
		confidence: span < confidenceSpan || segment.length < 4 || rises.length === 1 ? "low" : "ok",
	};
};
