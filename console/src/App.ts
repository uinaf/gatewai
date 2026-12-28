import { Schema } from "effect";
import { Head, Router, UiSchema } from "effect/ui";
import { Html, HtmlHead } from "effect/ui/html";

import { Shell } from "#/components/shell";
import { AppRoute } from "#/routes";
import { AlertsPage } from "#/pages/Alerts";
import { LedgerPage } from "#/pages/Ledger";
import { PoolsPage } from "#/pages/Pools";

const AppMessage = UiSchema.TaggedEnum({ ChangedRoute: { route: AppRoute } });

export const App = Html.component({
	name: "App",
	props: Schema.Struct({ route: AppRoute }),
	model: Schema.Struct({ route: AppRoute }),
	message: AppMessage,
}).make({
	init: ($) => ({ route: $.props.route }),
	update: { ChangedRoute: ($, { route }) => $.evolve({ route }) },
	subscriptions: ({ model }) => [
		Router.subscription(AppRoute, model.route, (route) => AppMessage.ChangedRoute({ route })),
	],
	head: () => [Head.title("gatewai"), HtmlHead.lang("en")],
	view: (h, { route }) =>
		AppRoute.match(route, {
			Pools: (route) => PoolsPage(h, { key: AppRoute.printPath(route), props: { route } }),
			Ledger: (route) => LedgerPage(h, { key: AppRoute.printPath(route), props: { route } }),
			Alerts: (route) => AlertsPage(h, { key: AppRoute.printPath(route), props: { route } }),
			NotFound: () =>
				Shell(h, {
					section: null,
					host: "—",
					title: "not found",
					children: [
						h.p
							.class("u-meta")
							.children(
								"no such page. ",
								h.a.attr("href", AppRoute.Pools.href()).children("pools →"),
							),
					],
				}),
		}),
});
