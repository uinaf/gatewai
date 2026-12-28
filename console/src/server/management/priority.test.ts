import fc from "fast-check";
import { expect, test } from "vite-plus/test";

import type { Credential } from "#/server/management/credential";
import { type Pin, planPriorities } from "#/server/management/priority";
import type { QuotaWindow } from "#/server/management/quota";

const account = (
	name: string,
	weekly: Partial<QuotaWindow> | null,
	extra: Partial<Credential> = {},
): Credential => ({
	name,
	authIndex: name,
	provider: "claude",
	label: name,
	plan: null,
	status: "active",
	statusMessage: null,
	cooldowns: [],
	success: 0,
	failed: 0,
	lastRefresh: null,
	recentRequests: [],
	websockets: null,
	priority: 0,
	renewsAt: null,
	quota: {
		observedAt: null,
		windows: weekly
			? [{ label: "weekly", usedPercent: 10, resetsAt: null, status: "allowed", ...weekly }]
			: [],
		credits: null,
		onDemand: null,
		bankedResets: null,
		plan: null,
		overage: null,
	},
	...extra,
});

const claude = new Set(["claude"]);
const now = Date.parse("2026-09-29T12:00:00Z");

test("the earliest weekly reset ranks highest; unusable accounts drop to 0", () => {
	const changes = planPriorities(
		[
			account("late", { resetsAt: "2026-10-05T21:00:00Z" }),
			account("soon", { resetsAt: "2026-10-03T08:00:00Z" }),
			account(
				"spent",
				{ resetsAt: "2026-09-30T06:00:00Z", usedPercent: 100, status: "limited" },
				{
					priority: 3,
				},
			),
			account("silent", null),
		],
		claude,
		now,
	);
	expect(changes).toEqual([
		{ name: "late", provider: "claude", from: 0, to: 1 },
		{ name: "soon", provider: "claude", from: 0, to: 2 },
		{ name: "spent", provider: "claude", from: 3, to: 0 },
	]);
});

test("providers not opted in are left alone", () => {
	const pool = [account("a", { resetsAt: "2026-10-03T08:00:00Z" })];
	expect(planPriorities(pool, new Set(["codex"]), now)).toEqual([]);
});

test("a reading past its reset is stale and drops to 0", () => {
	const pool = [
		account("reset", { resetsAt: "2026-09-29T11:00:00Z" }, { priority: 2 }),
		account("next", { resetsAt: "2026-10-03T08:00:00Z" }, { priority: 1 }),
	];
	expect(planPriorities(pool, claude, now)).toEqual([
		{ name: "reset", provider: "claude", from: 2, to: 0 },
	]);
});

test("resets within an hour count as equal and keep the current order", () => {
	const pool = [
		account("first", { resetsAt: "2026-10-03T17:00:23Z" }),
		account("preferred", { resetsAt: "2026-10-03T17:03:33Z" }, { priority: 1 }),
	];
	expect(planPriorities(pool, claude, now)).toEqual([
		{ name: "first", provider: "claude", from: 0, to: 1 },
		{ name: "preferred", provider: "claude", from: 1, to: 2 },
	]);
});

test("a pin keeps draining credits past its weekly window", () => {
	const pins = [{ provider: "codex", label: "drain" }];
	const codex = new Set(["codex"]);
	const spent = (balance: number): Credential => {
		const base = account(
			"drain",
			{ resetsAt: "2026-10-06T08:00:00Z", usedPercent: 100, status: "rejected" },
			{ provider: "codex", priority: 2 },
		);
		return { ...base, quota: { ...base.quota, credits: { balance, unlimited: false } } };
	};
	const other = account(
		"other",
		{ resetsAt: "2026-10-01T08:00:00Z" },
		{ provider: "codex", priority: 1 },
	);
	expect(planPriorities([other, spent(59_310)], codex, now, pins)).toEqual([]);
	expect(planPriorities([other, spent(0)], codex, now, pins)).toEqual([
		{ name: "drain", provider: "codex", from: 2, to: 0 },
	]);
});

test("a pin opts its provider in without reset ranking the rest", () => {
	const pool = [
		account("pinned", null, { provider: "xai" }),
		account("other", { resetsAt: "2026-10-01T08:00:00Z" }, { provider: "xai", priority: 4 }),
	];
	expect(planPriorities(pool, claude, now, [{ provider: "xai", label: "pinned" }])).toEqual([
		{ name: "pinned", provider: "xai", from: 0, to: 1 },
		{ name: "other", provider: "xai", from: 4, to: 0 },
	]);
});

const PROVIDERS = ["claude", "codex", "xai"];
const LABELS = ["a", "b", "c", "d"];
const HOUR = 3_600_000;

const STATUSES: ReadonlyArray<Credential["status"]> = [
	"active",
	"cooling",
	"disabled",
	"limited",
	"error",
];
const resetMinutes = fc
	.tuple(fc.integer({ min: -2, max: 12 }), fc.constantFrom(0, 1))
	.map(([slot, minute]) => slot * 30 + minute);
const anyWeekly = fc.option(
	fc.record({
		usedPercent: fc.constantFrom(0, 40, 99, 100),
		status: fc.constantFrom<QuotaWindow["status"]>("allowed", "unknown", "limited", "rejected"),
		resetsAt: fc.option(resetMinutes, { nil: null }),
	}),
	{ nil: null },
);
const servingWeekly = fc.record({
	usedPercent: fc.constantFrom(0, 40, 99),
	status: fc.constantFrom<QuotaWindow["status"]>("allowed", "unknown"),
	resetsAt: resetMinutes.filter((minutes) => minutes > 0),
});

const generatedAccount = fc.record({
	provider: fc.constantFrom("claude", "claude", ...PROVIDERS),
	label: fc.constantFrom(...LABELS),
	status: fc.oneof(
		{ arbitrary: fc.constantFrom<Credential["status"]>("active", "cooling"), weight: 3 },
		{ arbitrary: fc.constantFrom(...STATUSES), weight: 1 },
	),
	priority: fc.integer({ min: 0, max: 6 }),
	weekly: fc.oneof({ arbitrary: servingWeekly, weight: 3 }, { arbitrary: anyWeekly, weight: 1 }),
	credits: fc.option(fc.record({ balance: fc.constantFrom(0, 50), unlimited: fc.boolean() }), {
		nil: null,
	}),
});

const scenario = fc.record({
	pool: fc.array(generatedAccount, { maxLength: 12, size: "max" }).map((generated) =>
		generated.map((g, i) => {
			const base = account(
				`${g.provider}-${g.label}-${i}.json`,
				g.weekly && {
					usedPercent: g.weekly.usedPercent,
					status: g.weekly.status,
					resetsAt:
						g.weekly.resetsAt === null
							? null
							: new Date(now + g.weekly.resetsAt * 60_000).toISOString(),
				},
				{ provider: g.provider, label: g.label, status: g.status, priority: g.priority },
			);
			return { ...base, quota: { ...base.quota, credits: g.credits } };
		}),
	),
	providers: fc.subarray(["claude", ...PROVIDERS]).map((p) => new Set(p)),
	pins: fc.array(
		fc.record({ provider: fc.constantFrom(...PROVIDERS), label: fc.constantFrom(...LABELS) }),
		{ maxLength: 2 },
	),
});

const live = (c: Credential) => c.status === "active" || c.status === "cooling";
const weeklyOf = (c: Credential) => c.quota.windows.find((w) => w.label === "weekly");
const weeklyServes = (c: Credential) => {
	const weekly = weeklyOf(c);
	return (
		!weekly ||
		(weekly.usedPercent < 100 && weekly.status !== "limited" && weekly.status !== "rejected")
	);
};
const credits = (c: Credential) =>
	c.quota.credits !== null && (c.quota.credits.unlimited || c.quota.credits.balance > 0);
const isPinned = (c: Credential, pins: ReadonlyArray<Pin>) =>
	pins.some((pin) => pin.provider === c.provider && pin.label === c.label);
const pinServes = (c: Credential, pins: ReadonlyArray<Pin>) =>
	isPinned(c, pins) && live(c) && (weeklyServes(c) || credits(c));
const futureReset = (c: Credential): number | null => {
	const at = weeklyOf(c)?.resetsAt;
	return live(c) && weeklyServes(c) && at && Date.parse(at) > now ? Date.parse(at) : null;
};

const plan = (
	pool: ReadonlyArray<Credential>,
	providers: ReadonlySet<string>,
	pins: ReadonlyArray<Pin>,
) => {
	const changes = planPriorities(pool, providers, now, pins);
	const to = new Map(changes.map((change) => [change.name, change.to]));
	const applied = pool.map((c) => ({ ...c, priority: to.get(c.name) ?? c.priority }));
	const planned = new Set([...providers, ...pins.map((pin) => pin.provider)]);
	return { changes, applied, planned };
};

test("serving pins rank above every other account of their provider", () => {
	fc.assert(
		fc.property(scenario, ({ pool, providers, pins }) => {
			const { applied, planned } = plan(pool, providers, pins);
			for (const pinned of applied.filter((c) => planned.has(c.provider) && pinServes(c, pins))) {
				expect(pinned.priority).toBeGreaterThan(0);
				for (const other of applied) {
					if (other.provider !== pinned.provider || isPinned(other, pins)) continue;
					expect(pinned.priority).toBeGreaterThan(other.priority);
				}
			}
		}),
	);
});

test("a weekly reset more than an hour earlier ranks higher", () => {
	fc.assert(
		fc.property(scenario, ({ pool, providers, pins }) => {
			const { applied } = plan(pool, providers, pins);
			const ranked = applied.filter(
				(c) => providers.has(c.provider) && !isPinned(c, pins) && futureReset(c) !== null,
			);
			for (const early of ranked) {
				for (const late of ranked) {
					if (late.provider !== early.provider) continue;
					if ((futureReset(late) ?? 0) - (futureReset(early) ?? 0) <= HOUR) continue;
					expect(early.priority).toBeGreaterThan(late.priority);
					expect(late.priority).toBeGreaterThan(0);
				}
			}
		}),
		{ numRuns: 1000 },
	);
});

test("an account that cannot serve drops to 0", () => {
	fc.assert(
		fc.property(scenario, ({ pool, providers, pins }) => {
			const { applied, planned } = plan(pool, providers, pins);
			for (const c of applied) {
				if (!planned.has(c.provider) || pinServes(c, pins)) continue;
				if (!live(c) || !weeklyServes(c)) expect(c.priority).toBe(0);
			}
		}),
	);
});

test("applying a plan settles the pool", () => {
	fc.assert(
		fc.property(scenario, ({ pool, providers, pins }) => {
			const { applied } = plan(pool, providers, pins);
			expect(planPriorities(applied, providers, now, pins)).toEqual([]);
		}),
	);
});
