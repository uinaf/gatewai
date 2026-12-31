import { Effect, type Scope } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { expect, test } from "vite-plus/test";

import { PoolTile } from "#/components/pools/tile";
import { type Credential, type PoolsLoaded, ViewError } from "#/domain/views";
import { PoolsPageNoDeps } from "#/pages/Pools";
import { AppRoute } from "#/routes";

const loaded: PoolsLoaded = {
	host: "fixture",
	operator: null,
	fetchedAt: "2026-09-25T12:00:00Z",
	result: { ok: true, pools: { observedAt: "2026-09-25T12:00:00Z", credentials: [] } },
};

const unreachable = new ViewError({
	host: "fixture",
	operator: null,
	reason: "unreachable",
	message: "proxy unreachable",
});

const status = HtmlLocator.role("status");

const run = <A>(effect: Effect.Effect<A, never, Scope.Scope>) =>
	Effect.runPromise(Effect.scoped(effect));

test("the pools head announces the first load", () =>
	run(
		Effect.map(HtmlScene.make(PoolsPageNoDeps, { route: AppRoute.Pools({}) }), (scene) => {
			scene.keepPending("pools").expect(status).toHaveText("loading…");
			expect(scene.query(HtmlLocator.role("heading", { name: /gateway/ }))).toBeUndefined();
		}),
	));

test("a first-load failure is the fault panel, not the head line", () =>
	run(
		Effect.map(HtmlScene.make(PoolsPageNoDeps, { route: AppRoute.Pools({}) }), (scene) => {
			scene
				.loadFailed("pools", unreachable)
				.expect(HtmlLocator.role("heading", { name: "cannot reach the gateway on fixture." }))
				.toExist()
				.expect(status)
				.toHaveText("");
		}),
	));

test("the head reports a failure only once data is cached, with a retry", () =>
	run(
		Effect.map(HtmlScene.make(PoolsPageNoDeps, { route: AppRoute.Pools({}) }), (scene) => {
			scene
				.loaded("pools", loaded)
				.loadFailed("pools", unreachable)
				.expect(status)
				.toHaveText(/update failed\. proxy unreachable/)
				.expect(HtmlLocator.role("button", { name: "retry" }))
				.toExist();
		}),
	));

const credential: typeof Credential.Type = {
	name: "studio.json",
	authIndex: "studio",
	provider: "claude",
	label: "studio",
	plan: null,
	status: "cooling",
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
		observedAt: loaded.fetchedAt,
		windows: [
			{ label: "weekly fable", usedPercent: 9, resetsAt: null, status: "allowed" },
			{ label: "weekly", usedPercent: 100, resetsAt: "2026-09-27T18:00:00Z", status: "limited" },
		],
		credits: null,
		onDemand: null,
		bankedResets: null,
		plan: null,
		overage: null,
	},
};
const now = Date.parse(loaded.fetchedAt);
const tile = (overrides: Partial<typeof Credential.Type>, at = now) =>
	HtmlScene.make(PoolTile, { credential: { ...credential, ...overrides }, now: at });
const active = { status: "active" as const };

test("an account without quota readings says so in the meter's place", () =>
	run(
		Effect.map(tile({ ...active, quota: { ...credential.quota, windows: [] } }), (scene) => {
			scene.expect(Locator.className("tile")).toHaveText(/claude\s*studio\s*quota not reported/);
		}),
	));

test("a tile leads with the weekly balance, keeps other limits quiet and opens the account", () =>
	run(
		Effect.map(tile(active), (scene) => {
			scene
				.expect(Locator.className("tile"))
				.toHaveText(/0\s*%\s*left, resets in\s*2d 6h\s*fable 91%/)
				.expect(HtmlLocator.role("link", { name: /claude/ }))
				.toHaveAttribute("href", /\/ledger\?.*credential=studio\.json/);
		}),
	));

test("a monthly tile leads with the monthly balance and keeps the 5-hour session underneath", () =>
	run(
		Effect.map(
			tile({
				...active,
				provider: "fireworks-nexus",
				quota: {
					...credential.quota,
					windows: [
						{
							label: "monthly",
							usedPercent: 11,
							resetsAt: "2026-10-25T12:00:00Z",
							status: "allowed",
						},
						{
							label: "5-hour",
							usedPercent: 54,
							resetsAt: "2026-09-25T17:30:00Z",
							status: "allowed",
						},
					],
				},
			}),
			(scene) => {
				scene
					.expect(Locator.className("tile"))
					.toHaveText(/89\s*%\s*left, resets in\s*30d 0h\s*session 46%/);
			},
		),
	));

test("a cooldown reset asks for confirmation and Escape backs out", () =>
	run(
		Effect.map(
			tile({
				cooldowns: [{ scope: null, model: null, reason: null, until: "2026-09-25T13:30:00Z" }],
			}),
			(scene) => {
				scene
					.expect(Locator.text("cooling for 1h 30m"))
					.toExist()
					.click(HtmlLocator.role("button", { name: "reset cooldown for studio" }))
					.keydown(Locator.text("confirm reset"), "Escape");
				expect(scene.query(Locator.text("confirm reset"))).toBeUndefined();
			},
		),
	));

test("a stale tile keeps the last balance and shows its age", () =>
	run(
		Effect.map(tile(active, now + 3_600_000), (scene) => {
			scene
				.expect(Locator.className("tile"))
				.toHaveText(/0\s*%/)
				.expect(Locator.text("last reading 1h 00m ago"))
				.toExist();
		}),
	));

test("a banked reset is announced only in its last two days", () =>
	run(
		Effect.gen(function* () {
			for (const [expiresAt, shown] of [
				["2026-09-26T11:00:00Z", "reset expires in 23h 00m"],
				["2026-09-28T12:00:00Z", null],
				["2026-09-25T11:00:00Z", null],
			] as const) {
				const scene = yield* tile({
					...active,
					quota: { ...credential.quota, bankedResets: { available: 1, expiresAt } },
				});
				if (shown) scene.expect(Locator.text(shown)).toExist();
				else expect(scene.query(Locator.className("tile-expiry"))).toBeUndefined();
			}
		}),
	));
