import type { Html } from "effect/ui/html";

import { BurnDot, BurnLines, burnScale, burnState, lastReading } from "#/components/burn";
import type { quietLink } from "#/components/quiet-link";
import { Identity, Reading } from "#/components/tile";
import { stamp, until } from "#/domain/time";
import type { LedgerAccount } from "#/domain/views";

const SIZE = { width: 284, height: 72 };

const footer = (account: LedgerAccount, now: number) => {
	const { weekly, history } = account;
	const { stale, eta } = burnState(account, now);
	const last = weekly?.observedAt ?? history.at(-1)?.at;
	if (!last) return "no weekly quota readings yet";
	if (stale) return lastReading(last, now);
	if (eta) return `runs out ≈ ${until(eta, now)}`;
	if (weekly?.burned == null) return "collecting the first 24h";
	return weekly.resetsAt ? `resets ${until(weekly.resetsAt, now)}` : "";
};

export const LedgerTile = <M>(
	h: Html.H<M>,
	link: ReturnType<typeof quietLink<M>>,
	account: LedgerAccount,
	now: number,
) => {
	const { weekly, history, provider, label, range } = account;
	const { stale, eta } = burnState(account, now);
	const last = history.at(-1);
	const left = weekly?.left ?? (last ? 100 - last.usedPercent : null);
	const burned = weekly?.burned ?? null;
	return link
		.key(account.name)
		.class("tile", "tile-whole")
		.attr("data-stale", stale ? "" : undefined)
		.children(
			Identity(h, provider, provider, label),
			h.span.class("tile-row").children(
				Reading(h, burned, { quiet: stale || !burned }),
				h.span.class("visually-hidden").children(" used in the last 24h, "),
				h.span
					.class("tile-aside")
					.attr("data-empty", left === 0 ? "" : undefined)
					.children(left === null ? "" : `${Math.round(left)}% left`),
			),
			h.span
				.class("burn")
				.attrs({ "data-provider": provider, "aria-hidden": "true" })
				.children(
					h.svg
						.attrs({ viewBox: `0 0 ${SIZE.width} ${SIZE.height}`, preserveAspectRatio: "none" })
						.children(BurnLines(h, account, burnScale(range, SIZE.height, SIZE.width), SIZE, eta)),
					BurnDot(h, last, range),
				),
			h.span
				.class("tile-foot")
				.attr("title", weekly?.resetsAt ? `resets ${stamp(weekly.resetsAt)}` : undefined)
				.children(footer(account, now)),
		);
};
