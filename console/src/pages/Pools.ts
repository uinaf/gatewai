import { Layer, Schema } from "effect";
import { Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { Fault } from "#/components/pools/fault";
import { PoolTile, ResetCooldownLive } from "#/components/pools/tile";
import { FrameMessages, frameClock, pageFrame, refetchCommand } from "#/components/page-frame";
import { BillingTotals } from "#/components/billing";
import { Shell } from "#/components/shell";
import { TilesSkeleton } from "#/components/tile";
import { primaryWindow } from "#/domain/pools";
import type { Credential as CredentialSchema } from "#/domain/views";
import { GetPools } from "#/queries/GetPools";
import { AppRoute } from "#/routes";

type Credential = typeof CredentialSchema.Type;

const remaining = (credential: Credential) => {
	const window = primaryWindow(credential);
	return window ? 100 - window.usedPercent : Number.POSITIVE_INFINITY;
};

const byRoute = (a: Credential, b: Credential) =>
	b.priority - a.priority || remaining(a) - remaining(b) || a.label.localeCompare(b.label);

const PoolsPageMessage = UiSchema.TaggedEnum(FrameMessages);

const RefetchPools = refetchCommand("console/RefetchPools", GetPools);

const PoolsRoute = AppRoute.subset(["Pools"]);

export const PoolsPageNoDeps = Html.component({
	name: "PoolsPage",
	props: Schema.Struct({ route: PoolsRoute }),
	model: Schema.Struct({ now: Schema.NullOr(Schema.Number) }),
	message: PoolsPageMessage,
	queries: { pools: { query: GetPools, args: () => ({}) } },
}).make({
	init: () => ({ now: null }),
	update: {
		Ticked: ($, { now }) => $.evolve({ now }),
		ClickedRetry: ($) => $.run(RefetchPools.make()),
	},
	subscriptions: () => [frameClock(PoolsPageMessage)],
	view: (h, model) => {
		const retry = PoolsPageMessage.ClickedRetry();
		const state = pageFrame(h, {
			result: h.queries.pools,
			now: model.now,
			retry,
			reportFirstLoadError: false,
		});
		const { now, status, data: view } = state;

		if (!view) {
			const fault = state.error;
			return Shell(h, {
				section: "pools",
				host: fault?.host ?? "",
				stamp: { observedAt: null, now },
				title: "pools",
				status: [status],
				children: [
					fault
						? Fault(h, {
								pending: h.isRunning(RefetchPools) || h.queries.pools.waiting,
								reason: fault.reason,
								message: fault.message,
								host: fault.host,
								retry,
							})
						: TilesSkeleton(h, "loading pools"),
				],
			});
		}

		const { credentials, billing } = view.result.pools;
		const accounts = [...new Set(credentials.map((c) => c.provider))].flatMap((provider) =>
			credentials.filter((c) => c.provider === provider).toSorted(byRoute),
		);
		return Shell(h, {
			section: "pools",
			host: view.host,
			stamp: { observedAt: view.result.pools.observedAt, now },
			title: "pools",
			status: [status],
			headExtra: [h.span.class("page-note").children("long window left, time to reset")],
			children: [
				accounts.length === 0
					? h.p.class("u-meta", "pools-empty").children("no credentials.")
					: h.div
							.class("tiles", "u-ticks")
							.children(
								h.div
									.class("tiles-grid")
									.children(
										accounts.map((credential) =>
											PoolTile(h, { key: credential.name, props: { credential, now } }),
										),
									),
							),
				billing && billing.totals.length > 0 ? BillingTotals(h, billing) : null,
			],
		});
	},
});

export const PoolsPage = Component.provide(
	PoolsPageNoDeps,
	Layer.mergeAll(GetPools.layer, RefetchPools.layer, ResetCooldownLive),
	{ server: false },
);
