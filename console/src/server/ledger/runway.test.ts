import { expect, test } from "vite-plus/test";

import type { QuotaPoint } from "#/server/ledger/queries";
import { estimateRunway } from "#/server/ledger/runway";

const T0 = Date.parse("2026-09-15T00:00:00.000Z");
const at = (hours: number) => new Date(T0 + hours * 3_600_000).toISOString();
const point = (hours: number, usedPercent: number, reset = false): QuotaPoint => ({
	at: at(hours),
	label: "weekly",
	usedPercent,
	reset,
});

test("a linear drain extrapolates to 100 at the same rate", () => {
	const points = [point(0, 10), point(2, 20), point(4, 30), point(6, 40), point(8, 50)];
	const runway = estimateRunway(points, at(8), at(48));
	expect(runway).toEqual({ etaAt: at(18), ratePerHour: 5, confidence: "ok" });
});

test("the sample restarts at the last reset", () => {
	const points = [point(0, 60), point(4, 90), point(5, 0, true), point(7, 10), point(9, 20)];
	const runway = estimateRunway(points, at(9), at(72));
	expect(runway).toMatchObject({ ratePerHour: 5, etaAt: at(25), confidence: "low" });
});

test("flat readings last through reset; falling readings cannot establish a rate", () => {
	expect(estimateRunway([point(0, 40), point(3, 40)], at(3), at(72))).toMatchObject({
		etaAt: null,
		ratePerHour: 0,
	});
	expect(estimateRunway([point(0, 40), point(3, 30)], at(3), at(72))).toBeNull();
});

test("too few points or too little span yields nothing", () => {
	expect(estimateRunway([point(0, 40)], at(5), at(72))).toBeNull();
	expect(estimateRunway([point(0, 40), point(1, 50)], at(1), at(72))).toBeNull();
	expect(estimateRunway([], at(5), at(72))).toBeNull();
});

test("an eta after the reset means the window survives: no eta, rate kept", () => {
	const points = [point(0, 10), point(2, 12), point(4, 14)];
	const runway = estimateRunway(points, at(4), at(10));
	expect(runway).toEqual({ etaAt: null, ratePerHour: 1, confidence: "low" });
});

test("the rate reads the last 24 h up to now, so a quiet stretch slows it", () => {
	const points = [point(0, 0), point(10, 50)];
	const quiet = estimateRunway(points, at(30), at(72));
	expect(quiet?.ratePerHour).toBeCloseTo(50 / 24);
	expect(estimateRunway(points, at(48), at(72))).toBeNull();
});

test("exhaustion must precede a known reset and one burst stays low confidence", () => {
	const burst = [point(0, 0), point(2, 50), point(4, 50), point(6, 50)];
	expect(estimateRunway(burst, at(6), null)).toBeNull();
	expect(estimateRunway(burst, at(6), at(12))).toEqual({
		etaAt: null,
		confidence: "low",
		ratePerHour: 50 / 6,
	});
	expect(estimateRunway(burst, at(6), at(13))?.etaAt).toBe(at(12));
});

test.each(["5-hour", "session", "5h"])("a sustained drain can warn before a %s reset", (label) => {
	const readings = Array.from({ length: 25 }, (_, i) => ({ ...point(i / 6, i * 3.75), label }));
	expect(estimateRunway(readings, at(4), at(5))).toMatchObject({
		confidence: "ok",
		etaAt: at(4 + 4 / 9),
	});
});
