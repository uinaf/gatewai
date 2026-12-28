import { expect, test } from "vite-plus/test";

import { Effect } from "effect";
import { HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import type { AlertsLoaded, RuleView } from "#/domain/views";
import { AppRoute } from "#/routes";
import { AlertsPageNoDeps, pageWindow } from "#/pages/Alerts";

test("pageWindow keeps the ends and two pages either side of the current one", () => {
	expect(pageWindow(1, 3)).toEqual([1, 2, 3]);
	expect(pageWindow(10, 30)).toEqual([1, null, 8, 9, 10, 11, 12, null, 30]);
});
const now = "2026-09-25T12:00:00Z";
const since = "2026-09-25T11:48:00Z";
const account = {
	credential: "claude-personal.json",
	subject: "claude:personal",
	label: "personal",
};
const rule: RuleView = {
	id: "claude-weekly",
	scope: "provider:claude",
	condition: "weekly remaining below 10%",
	trigger: "below 10%",
	delivers: true,
	clear: [],
	clearSince: null,
	lastFired: since,
	firing: [
		{
			...account,
			since,
			detail: "personal has 8 percent of its weekly window",
			reading: { _tag: "Remaining", percent: 8 },
		},
	],
};
const view: AlertsLoaded = {
	ok: true,
	host: "fixture",
	operator: null,
	fetchedAt: now,
	observedAt: now,
	rules: [rule],
	incidents: [],
	page: 1,
	total: 0,
	error: null,
};
const incident = {
	...account,
	id: 1,
	rule_id: rule.id,
	what: "weekly low",
	detail: "weekly remaining 8% on personal",
	started_at: since,
	ended_at: now,
	retired: false,
};

const render = () =>
	Effect.map(
		HtmlScene.make(AlertsPageNoDeps, { route: AppRoute.Alerts({ search: { page: 1 } }) }),
		(scene) => scene.keepPending("pools"),
	);

test("the firing alert leads and links to its account, then recovery moves it into history", () =>
	Effect.runPromise(
		Effect.scoped(
			Effect.map(render(), (scene) => {
				scene
					.loaded("alerts", view)
					.expect(Locator.className("tile-firing"))
					.toHaveText(/claude weekly\s*personal\s*8\s*%\s*firing for 12m\s*below 10%/)
					.expect(Locator.attr("href", /\/ledger\?.*credential=claude-personal.json/))
					.toExist();
				scene
					.loaded("alerts", {
						...view,
						rules: [
							{
								...rule,
								firing: [],
								clear: [
									{
										subject: account.subject,
										detail: "weekly remaining 41% on personal",
										reading: { _tag: "Remaining", percent: 41 },
									},
								],
								clearSince: now,
							},
						],
						incidents: [incident],
						total: 1,
					})
					.expect(Locator.className("page-note"))
					.toHaveText("nothing firing")
					.expect(Locator.text("41% left", { exact: true }))
					.toExist()
					.expect(Locator.text("resolved fri 25 sep 12:00z", { exact: false }))
					.toExist();
				expect(scene.query(Locator.className("tile-firing"))).toBeUndefined();
			}),
		),
	));

test("the alert configuration error stays visible beside working rules", () =>
	Effect.runPromise(
		Effect.scoped(
			Effect.map(render(), (scene) => {
				const error = "GATEWAI_ALERTS_FILE: check fields and duplicate IDs at rule positions 2";
				scene
					.loaded("alerts", { ...view, error })
					.expect(Locator.text(error))
					.toExist()
					.expect(Locator.className("tile-firing"))
					.toExist();
			}),
		),
	));

test("missing and reset readings never report a healthy state", () =>
	Effect.runPromise(
		Effect.scoped(
			Effect.map(render(), (scene) => {
				for (const clear of [
					[
						{
							subject: account.subject,
							detail: "subject no longer reported",
							reading: { _tag: "Pending" } as const,
						},
					],
					[],
					[
						{
							subject: account.subject,
							detail: "weekly reset, awaiting a fresh reading on personal",
							reading: { _tag: "Pending" } as const,
						},
					],
				]) {
					scene
						.loaded("alerts", { ...view, rules: [{ ...rule, clear, firing: [] }] })
						.expect(Locator.className("page-note"))
						.toHaveText("readings unavailable");
					expect(scene.query(Locator.text("nothing firing"))).toBeUndefined();
				}
			}),
		),
	));

test("the full list reveals older incidents and links to the next page", () =>
	Effect.runPromise(
		Effect.scoped(
			Effect.map(render(), (scene) => {
				scene.loaded("alerts", {
					...view,
					total: 21,
					incidents: Array.from({ length: 20 }, (_, id) => ({ ...incident, id })),
				});
				expect(scene.all(Locator.className("incident"))).toHaveLength(5);
				scene.click("all 21").expect(Locator.attr("href", "/alerts?page=2")).toExist();
				expect(scene.all(Locator.className("incident"))).toHaveLength(20);
			}),
		),
	));
