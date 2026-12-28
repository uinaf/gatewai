import { Layer, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, Router, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { FiringTile, IncidentRow, RuleTile, missing } from "#/components/alerts/rows";
import { FrameMessages, frameClock, pageFrame, refetchCommand } from "#/components/page-frame";
import { Refetching } from "#/components/query-state";
import { quietLink } from "#/components/quiet-link";
import { isStale, Shell } from "#/components/shell";
import { TilesSkeleton } from "#/components/tile";
import { span } from "#/domain/time";
import { GetAlerts } from "#/queries/GetAlerts";
import { GetPools } from "#/queries/GetPools";
import { AppRoute } from "#/routes";
import { ALERTS_PAGE_SIZE } from "#/domain/views";

const AlertsRoute = AppRoute.subset(["Alerts"]);

export const pageWindow = (current: number, total: number): ReadonlyArray<number | null> => {
	const keep = new Set([1, total, current - 2, current - 1, current, current + 1, current + 2]);
	const out: Array<number | null> = [];
	for (let p = 1; p <= total; p += 1) {
		if (keep.has(p)) out.push(p);
		else if (out.at(-1) !== null) out.push(null);
	}
	return out;
};

const RECENT = 5;

const AlertsPageMessage = UiSchema.TaggedEnum({
	...FrameMessages,
	ToggledHistory: {},
	ChosePage: { page: Schema.Number },
});

const RefetchAlerts = refetchCommand("console/RefetchAlerts", GetAlerts);

export const AlertsPageNoDeps = Html.component({
	name: "AlertsPage",
	props: Schema.Struct({ route: AlertsRoute }),
	model: Schema.Struct({ now: Schema.NullOr(Schema.Number), more: Schema.Boolean }),
	message: AlertsPageMessage,
	queries: {
		alerts: { query: GetAlerts, args: ({ props }) => ({ page: props.route.search.page }) },
		pools: { query: GetPools, args: () => ({}) },
	},
}).make({
	init: () => ({ now: null, more: false }),
	update: {
		ToggledHistory: ($) => $.evolve({ more: !$.model.more }),
		Ticked: ($, { now }) => $.evolve({ now }),
		ClickedRetry: ($) => $.run(RefetchAlerts.make()),
		ChosePage: ($, { page }) =>
			$.run(
				Router.patchSearch(AppRoute, $.props.route, { page }, { history: "push" }).pipe(
					Command.asNoop,
				),
			),
	},
	subscriptions: () => [frameClock(AlertsPageMessage)],
	view: (h, model) => {
		const { page } = h.props.route.search;
		const state = pageFrame(h, {
			result: h.queries.alerts,
			now: model.now,
			retry: AlertsPageMessage.ClickedRetry(),
		});
		const { now, data: view } = state;
		const switching = state.fetching && view !== undefined && view.page !== page;
		const firing = view?.rules.reduce((sum, r) => sum + r.firing.length, 0) ?? 0;
		const pools = AsyncResult.isSuccess(h.queries.pools)
			? h.queries.pools.value.result.pools.credentials
			: [];
		const etaOf = (credential: string) => {
			const forecast = pools
				.find((item) => item.name === credential)
				?.forecasts?.find((item) => item.label === "weekly");
			return forecast?.confidence === "ok" &&
				forecast.etaAt &&
				Date.parse(forecast.etaAt) > (now ?? 0)
				? forecast.etaAt
				: null;
		};
		const nowIso = new Date(now ?? 0).toISOString();
		const stale = isStale({ observedAt: view?.observedAt ?? null, now });
		const unavailable =
			stale || !!view?.error || !!state.error || !view?.rules.length || view.rules.some(missing);
		const quiet = view?.rules.filter((rule) => !rule.firing.length) ?? [];
		const expanded = page > 1 || model.more;
		const pages = Math.ceil((view?.total ?? 0) / ALERTS_PAGE_SIZE);
		const ongoing = view?.incidents.filter((item) => !item.ended_at).length ?? 0;
		const past = view?.incidents.filter((item) => expanded || item.ended_at) ?? [];
		return Shell(h, {
			section: "alerts",
			host: view?.host ?? "",
			stamp: { observedAt: view?.observedAt ?? null, now },
			title: "alerts",
			status: [state.status],
			headExtra: [
				view
					? h.span
							.class("page-note", firing ? "visually-hidden" : undefined)
							.attr("role", "status")
							.children(
								firing
									? `${firing} firing`
									: stale && view.observedAt
										? `no readings for ${span(view.observedAt, nowIso)}`
										: unavailable
											? "readings unavailable"
											: [
													h.span.class("u-dot", "u-dot--ok").attr("aria-hidden", "true"),
													"nothing firing",
												],
							)
					: null,
			],
			children: [
				view?.error ? h.p.class("u-meta").children(view.error) : null,
				!view
					? state.loading
						? TilesSkeleton(h, "loading alerts")
						: h.p.class("u-meta").children("alerts unavailable.")
					: h.div.class("tiles", "u-ticks").children(
							h.div
								.class("tiles-grid", "tiles-rules")
								.style({ "--rule-columns": String(quiet.length > 5 ? 3 : quiet.length || 1) })
								.children(
									view.rules.flatMap((rule) =>
										rule.firing.map((item) =>
											FiringTile(h, rule, item, {
												eta: item.reading._tag === "Remaining" ? etaOf(item.credential) : null,
												now: now ?? 0,
											}),
										),
									),
									quiet.map((rule) => RuleTile(h, rule, stale)),
								),
						),
				view
					? h.section.class("incidents").children(
							h.div.class("incidents-head").children(
								h.h2(expanded ? "incidents" : "before"),
								page === 1 && (past.length > RECENT || view.total - ongoing > RECENT)
									? h.button
											.attrs({
												type: "button",
												"aria-expanded": expanded ? "true" : "false",
												"aria-controls": "incidents",
											})
											.on("click", AlertsPageMessage.ToggledHistory())
											.children(expanded ? "show less" : `all ${view.total}`)
									: null,
							),
							Refetching(h, switching, [
								h.div
									.attr("id", "incidents")
									.children(
										past.length
											? past
													.slice(0, expanded ? undefined : RECENT)
													.map((item) => IncidentRow(h, item, nowIso))
											: h.p.class("u-meta").children("no incidents yet."),
									),
							]),
							pages > 1 && expanded
								? h.div.class("incidents-head").children(
										h.span
											.class("u-meta")
											.children(
												switching
													? `loading page ${page}…`
													: `${(view.page - 1) * ALERTS_PAGE_SIZE + 1}–${Math.min(view.total, view.page * ALERTS_PAGE_SIZE)} of ${view.total}`,
											),
										h.nav
											.class("u-pager")
											.attr("aria-label", "incident pages")
											.children(
												pageWindow(page, pages).map((p, i) =>
													p === null
														? h.span
																.key(`gap-${i}`)
																.class("u-meta")
																.attr("aria-hidden", "true")
																.children("…")
														: quietLink(
																h,
																AppRoute.Alerts.href({ search: { page: p } }),
																AlertsPageMessage.ChosePage({ page: p }),
															)
																.key(String(p))
																.attr("aria-current", p === page ? "page" : undefined)
																.children(String(p).padStart(2, "0")),
												),
											),
									)
								: null,
						)
					: null,
			],
		});
	},
});

export const AlertsPage = Component.provide(
	AlertsPageNoDeps,
	Layer.mergeAll(GetAlerts.layer, GetPools.layer, RefetchAlerts.layer),
	{ server: false },
);
