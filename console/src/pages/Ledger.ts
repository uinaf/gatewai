import { Layer, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, Router, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { AccountView } from "#/components/ledger/account";
import { LedgerTile } from "#/components/ledger/tiles";
import { FrameMessages, frameClock, pageFrame, refetchCommand } from "#/components/page-frame";
import { Refetching } from "#/components/query-state";
import { quietLink } from "#/components/quiet-link";
import { Shell } from "#/components/shell";
import { TilesSkeleton } from "#/components/tile";
import { type LedgerQuery, Preset } from "#/domain/views";
import { GetLedger } from "#/queries/GetLedger";
import { GetPools } from "#/queries/GetPools";
import { AppRoute } from "#/routes";

const LedgerRoute = AppRoute.subset(["Ledger"]);
type LedgerRoute = typeof LedgerRoute.Type;

const queryOf = ({ search }: LedgerRoute): LedgerQuery => ({
	preset: search.preset,
	...(search.credential === undefined ? {} : { credential: search.credential }),
});

const LedgerPageMessage = UiSchema.TaggedEnum({
	...FrameMessages,
	SelectedCredential: { credential: Schema.String },
	ChoseRange: { preset: Preset },
});

const RefetchLedger = refetchCommand("console/RefetchLedger", GetLedger);

const hrefWith = (route: LedgerRoute, search: Partial<LedgerRoute["search"]>) =>
	AppRoute.Ledger.href({ search: { ...route.search, ...search } });

const patch = (route: LedgerRoute, search: Partial<LedgerRoute["search"]>) =>
	Router.patchSearch(AppRoute, route, search, { history: "push" }).pipe(Command.asNoop);

export const LedgerPageNoDeps = Html.component({
	name: "LedgerPage",
	props: Schema.Struct({ route: LedgerRoute }),
	model: Schema.Struct({ now: Schema.NullOr(Schema.Number) }),
	message: LedgerPageMessage,
	queries: {
		ledger: { query: GetLedger, args: ({ props }) => queryOf(props.route) },
		pools: { query: GetPools, args: () => ({}) },
	},
}).make({
	init: () => ({ now: null }),
	update: {
		Ticked: ($, { now }) => $.evolve({ now }),
		ClickedRetry: ($) => $.run(RefetchLedger.make()),
		SelectedCredential: ($, { credential }) => $.run(patch($.props.route, { credential })),
		ChoseRange: ($, { preset }) => $.run(patch($.props.route, { preset })),
	},
	subscriptions: () => [frameClock(LedgerPageMessage)],
	view: (h, model) => {
		const { route } = h.props;
		const { preset, credential } = route.search;
		const state = pageFrame(h, {
			result: h.queries.ledger,
			now: model.now,
			retry: LedgerPageMessage.ClickedRetry(),
		});
		const { now, data: view } = state;
		const switching =
			view !== undefined && (view.query.preset !== preset || view.query.credential !== credential);
		const failed = !view && state.error !== null && !h.queries.ledger.waiting;
		const link = (name: string) =>
			quietLink(
				h,
				hrefWith(route, { credential: name }),
				LedgerPageMessage.SelectedCredential({ credential: name }),
			);
		const pools = AsyncResult.isSuccess(h.queries.pools)
			? h.queries.pools.value.result.pools.credentials
			: [];
		return Shell(h, {
			section: "ledger",
			host: view?.host ?? "",
			stamp: { observedAt: view?.observedAt ?? null, now },
			title: "ledger",
			status: [
				credential === undefined
					? null
					: h.nav
							.class("range-links")
							.attr("aria-label", "range")
							.children(
								Preset.literals.map((value) =>
									quietLink(
										h,
										hrefWith(route, { preset: value }),
										LedgerPageMessage.ChoseRange({ preset: value }),
									)
										.key(value)
										.attr("aria-current", value === preset ? "page" : undefined)
										.children(value),
								),
							),
				state.status,
			],
			headExtra: [h.span.class("page-note").children("used in the last 24h")],
			children: [
				view?.queue
					? h.p
							.class("u-meta")
							.children(
								`at last read: ${view.queue.depth} queued${view.queue.oldestSeconds === null ? "" : ` · oldest ${view.queue.oldestSeconds}s`} · ${view.queue.lost} lost in total`,
							)
					: null,
				view?.error
					? h.p.class("u-meta").attr("role", "status").children(`collector: ${view.error}`)
					: null,
				!view
					? failed
						? h.p.class("u-meta").children("quota history unavailable.")
						: TilesSkeleton(h, "loading ledger")
					: Refetching(h, switching, [
							credential !== undefined
								? AccountView(h, {
										accounts: view.accounts,
										selected: view.selected,
										credential: pools.find((item) => item.name === view.selected?.name),
										now,
										link,
									})
								: view.accounts.length === 0
									? h.p.class("u-meta").children("no accounts collected yet.")
									: h.div
											.class("tiles", "u-ticks")
											.children(
												h.div
													.class("tiles-grid")
													.children(
														view.accounts.map((account) =>
															LedgerTile(h, link(account.name), account, now),
														),
													),
											),
							credential === undefined && view.archived.length > 0
								? h.details.class("quiet-details").children(
										h.summary.children(`archived accounts · ${view.archived.length}`),
										view.archived.map((account) =>
											link(account.name)
												.key(account.name)
												.class("quiet-line")
												.children(
													h.span(account.provider, " ", h.small(account.label)),
													h.small(account.name),
												),
										),
									)
								: null,
						]),
			],
		});
	},
});

export const LedgerPage = Component.provide(
	LedgerPageNoDeps,
	Layer.mergeAll(GetLedger.layer, GetPools.layer, RefetchLedger.layer),
	{ server: false },
);
