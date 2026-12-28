import { expect, test } from "vite-plus/test";

process.env.TZ = "Pacific/Auckland";

import { clock, dateTime, day, dayMonth, dayTick, resetsIn, stamp, until } from "#/domain/time";

test("every date format reads UTC whatever the local zone", () => {
	const iso = "2026-09-19T08:05:00+03:00";
	expect(stamp(iso)).toBe("sat 19 sep 05:05z");
	expect(day(iso)).toBe("19 sep 2026");
	expect(dayMonth(iso)).toBe("19 sep");
	expect(dateTime(iso)).toBe("19 sep 05:05");
	expect(clock(iso)).toBe("05:05");
	expect(dayTick(iso)).toBe("sat 19");
});

test("an unreadable instant formats as never or blank, never as NaN", () => {
	expect(stamp(null)).toBe("never");
	expect(stamp("nope")).toBe("never");
	expect([day("nope"), dayMonth("nope"), dateTime("nope"), clock("nope")]).toEqual([
		"",
		"",
		"",
		"",
	]);
});

const now = Date.parse("2026-09-16T12:00:00Z");
const at = (offsetMs: number) => new Date(now + offsetMs).toISOString();

test("resetsIn picks the coarsest useful unit", () => {
	expect(resetsIn(at(41 * 60_000), now)).toBe("in 41m");
	expect(resetsIn(at((60 + 12) * 60_000), now)).toBe("in 1h 12m");
	expect(resetsIn(at((2 * 24 + 21) * 3_600_000), now)).toBe("in 2d 21h");
	expect(resetsIn(at(-1), now)).toBe("now");
	expect(resetsIn(null, now)).toBe("");
	expect(until(at((2 * 24 + 21) * 3_600_000), now)).toBe("2d 21h");
	expect(until(at(-1), now)).toBe("now");
});
