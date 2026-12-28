import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, type View } from "effect/ui";
import { Html } from "effect/ui/html";

import { GetFiringCount } from "#/queries/GetFiringCount";
import { ago } from "#/domain/time";
import { AppRoute } from "#/routes";

const PAGE_STALE_MS = 90_000;

interface Stamp {
	readonly observedAt: string | null;
	readonly now: number | null;
}

export const isStale = ({ observedAt, now }: Stamp) => {
	const observed = observedAt === null ? Number.NaN : Date.parse(observedAt);
	return now === null || !Number.isFinite(observed) || now - observed > PAGE_STALE_MS;
};

const StampView = <M>(h: Html.H<M>, stamp: Stamp, host: string) => {
	const stale = isStale(stamp);
	const observed =
		stamp.now === null ? "not observed yet" : `observed ${ago(stamp.observedAt, stamp.now)}`;
	const detail = host ? `${host} · ${observed}` : observed;
	return h.span
		.class("stamp", "u-tip")
		.attrs({
			"data-stale": stale ? "" : undefined,
			"data-tip": detail,
			tabindex: "0",
			"aria-label": `${stale ? "stale" : "live"}, ${detail}`,
		})
		.children(
			h.span.class("u-dot", stale ? "u-dot--warn" : "u-dot--ok").attr("aria-hidden", "true"),
			stale ? "stale" : null,
		);
};

const FiringBadgeNoDeps = Html.component({
	name: "FiringBadge",
	model: Schema.Struct({}),
	message: Schema.Never,
	queries: { firing: { query: GetFiringCount, args: () => ({}) } },
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) => {
		const firing = AsyncResult.isSuccess(h.queries.firing) ? (h.queries.firing.value ?? 0) : 0;
		return firing > 0
			? h.span
					.class("nav-firing")
					.attr("aria-label", `, ${firing} firing`)
					.children(h.span.class("u-dot", "u-dot--error").attr("aria-hidden", "true"))
			: h.span.attr("hidden", "");
	},
});

const FiringBadge = Component.provide(FiringBadgeNoDeps, GetFiringCount.layer, { server: false });

type Section = "pools" | "ledger" | "alerts";

const SECTIONS: ReadonlyArray<{ readonly section: Section; readonly href: () => string }> = [
	{ section: "pools", href: () => AppRoute.Pools.href() },
	{ section: "ledger", href: () => AppRoute.Ledger.href() },
	{ section: "alerts", href: () => AppRoute.Alerts.href() },
];

interface ShellOptions<
	M,
	C extends View.Children<M>,
	S extends View.Children<M>,
	E extends View.Children<M>,
> {
	readonly section: Section | null;
	readonly host: string;
	readonly stamp?: Stamp;
	readonly title?: string;
	readonly status?: S;
	readonly headExtra?: E;
	readonly children: C;
}

export const Shell = <
	M,
	C extends View.Children<M>,
	S extends View.Children<M> = [],
	E extends View.Children<M> = [],
>(
	h: Html.H<M>,
	options: ShellOptions<M, C, S, E>,
) =>
	h.div.class("console-shell").children(
		h.header.class("u-topbar").children(
			h.div.class("u-shell-wide", "u-topbar-row").children(
				h.a
					.class("u-topbar-mark")
					.attr("href", AppRoute.Pools.href())
					.children(
						h.img.attrs({
							src: "/uinaf-computer.png",
							alt: "",
							width: "20",
							height: "20",
						}),
						"gatewai",
					),
				h.nav
					.class("u-topbar-nav")
					.attr("aria-label", "sections")
					.children(
						SECTIONS.map(({ section, href }) =>
							h.a
								.key(section)
								.attrs({
									href: href(),
									"aria-current": options.section === section ? "page" : undefined,
								})
								.children(section, section === "alerts" ? FiringBadge(h, {}) : null),
						),
					),
				h.div
					.class("u-topbar-actions")
					.children(options.stamp ? StampView(h, options.stamp, options.host) : null),
			),
		),
		h.main
			.class("u-shell-wide", "console-main")
			.children(
				options.title
					? h.div
							.class("page-head")
							.children(
								h.h1(options.title),
								options.stamp
									? h.span.class("stamp-narrow").children(StampView(h, options.stamp, options.host))
									: null,
								options.status ?? [],
								options.headExtra ?? [],
							)
					: null,
				options.children,
			),
	);
