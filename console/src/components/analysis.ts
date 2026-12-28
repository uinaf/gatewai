import type { Html } from "effect/ui/html";

import { dayMonth } from "#/domain/time";
import type { QuotaAnalysis } from "#/domain/analysis";

export const PastWeeks = <M>(h: Html.H<M>, cycles: QuotaAnalysis["cycles"], now: number) => {
	const past = cycles.filter((cycle) => Date.parse(cycle.to) <= now);
	if (past.length === 0) return null;
	return h.details.class("quiet-details").children(
		h.summary("past weeks"),
		past.map((cycle) =>
			h.div
				.key(`${cycle.label}:${cycle.to}`)
				.class("quiet-line")
				.children(
					h.span.children(
						`${dayMonth(cycle.from)} – ${dayMonth(cycle.to)}`,
						cycle.label === "weekly" ? "" : ` · ${cycle.label.replace(/^weekly /, "")}`,
					),
					h.span.children(
						cycle.complete ? "" : "partial · ",
						`${Math.round(cycle.usedPercent)}% used`,
					),
				),
		),
	);
};
