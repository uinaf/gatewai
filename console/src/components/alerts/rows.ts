import type { Html } from "effect/ui/html";

import { Identity, Reading } from "#/components/tile";
import { dayMonth, span, stamp, until } from "#/domain/time";
import type { AlertsLoaded, Reading as RuleReading, RuleView } from "#/domain/views";
import { AppRoute } from "#/routes";

type Incident = AlertsLoaded["incidents"][number];
type Firing = RuleView["firing"][number];
type Row = { readonly detail: string; readonly reading: RuleReading };

const providerOf = (subject: string) => /^([^:]+):/.exec(subject)?.[1];
const title = (rule: string) => rule.replaceAll("-", " ");
const pending = (row: Row) => !row.detail || row.reading._tag === "Pending";
export const missing = (rule: RuleView) => !rule.clear.length || rule.clear.some(pending);

const reading = (rule: RuleView) => {
	const first = rule.clear[0];
	if (!first || pending(first)) return "—";
	if (first.reading._tag === "Remaining") return `${first.reading.percent}% left`;
	const all = (test: (value: RuleReading) => boolean) =>
		rule.clear.every((row) => test(row.reading));
	if (all((value) => value._tag === "Requests" && value.requests === 0)) return "no requests";
	if (all((value) => value._tag === "Requests")) {
		const failed = rule.clear.reduce(
			(sum, row) => sum + (row.reading._tag === "Requests" ? row.reading.failed : 0),
			0,
		);
		return failed ? `${failed} failed` : "no failures";
	}
	const affected = rule.clear.find(
		({ reading: value }) =>
			(value._tag === "Health" && !value.active) || (value._tag === "Cooling" && value.cooling),
	);
	if (affected) return affected.detail;
	return first.reading._tag === "Text" ? "ok" : "none";
};

export const FiringTile = <M>(
	h: Html.H<M>,
	rule: RuleView,
	firing: Firing,
	options: { readonly eta: string | null; readonly now: number },
) => {
	const { eta, now } = options;
	const provider = providerOf(firing.subject);
	const percent = firing.reading._tag === "Remaining" ? firing.reading.percent : null;
	const children = [
		provider
			? Identity(h, provider, title(rule.id), firing.label)
			: h.span
					.class("tile-identity")
					.children(
						h.span.children(
							title(rule.id),
							firing.credential === "collector" ? null : h.small(firing.label),
						),
					),
		h.span
			.class("tile-row")
			.children(
				percent === null
					? h.span.class("tile-message").children(firing.detail || "unavailable")
					: Reading(h, percent, { empty: true }),
				eta ? h.span.class("tile-aside").children(`runs out ≈ ${until(eta, now)}`) : null,
			),
		h.span
			.class("tile-foot", "tile-row")
			.children(
				h.span
					.attr("title", stamp(firing.since))
					.children(`firing for ${span(firing.since, new Date(now).toISOString())}`),
				h.span.class("tile-aside").children(rule.trigger),
			),
	];
	const key = `${rule.id}:${firing.subject}`;
	return firing.credential && firing.credential !== "collector"
		? h.a
				.key(key)
				.class("tile", "tile-whole", "tile-firing")
				.attr("href", AppRoute.Ledger.href({ search: { credential: firing.credential } }))
				.children(children)
		: h.div.key(key).class("tile", "tile-firing").children(children);
};

export const RuleTile = <M>(h: Html.H<M>, rule: RuleView, unavailable: boolean) =>
	h.div
		.key(rule.id)
		.class("tile", "tile-rule")
		.attr("title", [rule.scope, rule.condition, rule.clear[0]?.detail].filter(Boolean).join(" · "))
		.children(
			h.span.class("rule-name").children(title(rule.id)),
			h.span.class("rule-now").children(unavailable ? "—" : reading(rule)),
			h.small
				.attr("title", rule.lastFired ? stamp(rule.lastFired) : undefined)
				.children(rule.lastFired ? `last ${dayMonth(rule.lastFired)}` : "never fired"),
		);

export const IncidentRow = <M>(h: Html.H<M>, item: Incident, now: string) => {
	const provider = providerOf(item.subject);
	return h.details
		.key(String(item.id))
		.class("incident")
		.children(
			h.summary
				.class("quiet-line")
				.children(
					h.time
						.attrs({ datetime: item.started_at, title: stamp(item.started_at) })
						.children(dayMonth(item.started_at)),
					h.span.children([provider, item.what].filter(Boolean).join(" ")),
					h.span
						.class(item.ended_at ? undefined : "is-error")
						.children(
							item.ended_at
								? span(item.started_at, item.ended_at)
								: `${span(item.started_at, now)}, ongoing`,
						),
				),
			h.div
				.class("incident-info")
				.children(
					h.span(
						item.detail || item.label,
						item.retired ? " · retired rule" : "",
						item.ended_at ? ` · resolved ${stamp(item.ended_at)}` : "",
					),
					item.credential && item.credential !== "collector"
						? h.a
								.attr("href", AppRoute.Ledger.href({ search: { credential: item.credential } }))
								.children("open account")
						: null,
				),
		);
};
