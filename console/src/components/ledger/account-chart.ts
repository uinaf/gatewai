import { Option, Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html, HtmlCommand, HtmlSubscription } from "effect/ui/html";

import { BurnDot, BurnLines, burnScale } from "#/components/burn";
import { dayMonth, stamp } from "#/domain/time";
import { LedgerAccount, type WeeklyPoint } from "#/domain/views";

const WIDTH = 1000;
const HEIGHT = 220;

const left = (point: WeeklyPoint) => `${Number((100 - point.usedPercent).toFixed(2))}%`;
const event = (point: WeeklyPoint) =>
	[point.gap ? "gap" : "", point.reset ? "reset" : ""].filter(Boolean).join(" · ");

const Chart = Html.ref("AccountChart", "svg");
const Box = Schema.Struct({ left: Schema.Number, width: Schema.Number });

const AccountChartMessage = UiSchema.TaggedEnum({
	MeasuredChart: { box: Schema.NullOr(Box) },
	MovedPointer: { x: Schema.Number },
	LeftChart: {},
	ResizedWindow: {},
});

const nearestAt = (account: LedgerAccount, box: typeof Box.Type, pointer: number) => {
	if (!box.width) return null;
	const { from, end } = burnScale(account.range, HEIGHT, WIDTH);
	const at = from + ((pointer - box.left) / box.width) * (end - from);
	let nearest: string | null = null;
	let distance = Infinity;
	for (const point of account.history) {
		const offset = Math.abs(Date.parse(point.at) - at);
		if (offset < distance) {
			distance = offset;
			nearest = point.at;
		}
	}
	return nearest;
};

export const AccountChart = Html.component({
	name: "AccountChart",
	props: Schema.Struct({ account: LedgerAccount, eta: Schema.NullOr(Schema.String) }),
	model: Schema.Struct({
		hover: Schema.NullOr(Schema.String),
		box: Schema.NullOr(Box),
		pointer: Schema.NullOr(Schema.Number),
	}),
	message: AccountChartMessage,
}).make({
	init: () => ({ hover: null, box: null, pointer: null }),
	update: {
		MovedPointer: ($, { x }) =>
			$.model.box === null
				? $.evolve({ pointer: x }).run(
						HtmlCommand.measure(Chart, (rect) =>
							AccountChartMessage.MeasuredChart({
								box: Option.match(rect, {
									onNone: () => null,
									onSome: ({ left, width }) => ({ left, width }),
								}),
							}),
						),
					)
				: $.evolve({ pointer: x, hover: nearestAt($.props.account, $.model.box, x) }),
		MeasuredChart: ($, { box }) => {
			const { pointer } = $.model;
			return pointer === null
				? $.model
				: $.evolve({
						box,
						hover: box === null ? null : nearestAt($.props.account, box, pointer),
					});
		},
		LeftChart: ($) => $.evolve({ hover: null, box: null, pointer: null }),
		ResizedWindow: ($) => $.evolve({ box: null }),
	},
	subscriptions: () => [HtmlSubscription.onWindow("resize", AccountChartMessage.ResizedWindow())],
	view: (h, model) => {
		const { account, eta } = h.props;
		const { history, range, provider } = account;
		if (!history.length)
			return h.p.class("chart-empty").children("no weekly quota readings in range.");
		const scale = burnScale(range, HEIGHT, WIDTH);
		const hovered = history.find((point) => point.at === model.hover);
		const crosshair = hovered ? scale.x(Date.parse(hovered.at)) : 0;
		const resets = history.filter((point) => point.reset).length;
		const gaps = history.filter((point) => point.gap).length;
		const resetsAt = Date.parse(account.weekly?.resetsAt ?? "");
		const place = (at: number) => ({ left: `${scale.x(at) / (WIDTH / 100)}%` });
		return h.div.children(
			h.div
				.class("burn", "burn-large")
				.attr("data-provider", provider)
				.children(
					h.svg
						.ref(Chart)
						.attrs({
							viewBox: `0 0 ${WIDTH} ${HEIGHT}`,
							preserveAspectRatio: "none",
							role: "img",
							"aria-label": `weekly quota left · ${history.length} readings · ${resets} resets · ${gaps} gaps`,
						})
						.on("pointermove", ({ x }) => AccountChartMessage.MovedPointer({ x }))
						.on("pointerleave", AccountChartMessage.LeftChart())
						.children(
							BurnLines(h, account, scale, { width: WIDTH, height: HEIGHT }, eta),
							hovered
								? h.line
										.key("crosshair")
										.class("burn-crosshair")
										.attrs({
											x1: String(crosshair),
											x2: String(crosshair),
											y1: "0",
											y2: String(HEIGHT),
										})
								: null,
						),
					BurnDot(h, history.at(-1), range),
					hovered
						? h.div
								.class("burn-tip")
								.attrs({
									"data-side": crosshair > WIDTH / 2 ? "left" : undefined,
									"aria-hidden": "true",
								})
								.children(stamp(hovered.at), h.strong(`${left(hovered)} left`), event(hovered))
						: null,
				),
			h.div
				.class("burn-axis")
				.attr("aria-hidden", "true")
				.children(
					h.span.style({ left: "0%" }).children(dayMonth(range.from)),
					h.span.style(place(scale.to)).children("now"),
					resetsAt > scale.to
						? h.span
								.attr("data-end", scale.x(resetsAt) > WIDTH * 0.9 ? "" : undefined)
								.style(place(resetsAt))
								.children("resets")
						: null,
				),
			h.details
				.class("quiet-details", "burn-readings")
				.children(
					h.summary("readings"),
					h.table
						.class("u-table")
						.children(
							h.thead(h.tr(h.th("observed"), h.th("left"), h.th("event"))),
							h.tbody(
								history
									.toReversed()
									.map((point) =>
										h.tr
											.key(point.at)
											.children(h.td(stamp(point.at)), h.td(left(point)), h.td(event(point))),
									),
							),
						),
				),
		);
	},
});
