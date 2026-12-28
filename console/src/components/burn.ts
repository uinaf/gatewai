import type { Html } from "effect/ui/html";

import type { LedgerAccount, WeeklyPoint } from "#/domain/views";
import { span } from "#/domain/time";

const WEEK_MS = 7 * 86_400_000;
const STALE_MS = 30 * 60_000;

export const burnState = (
	{ weekly, etaAt }: Pick<LedgerAccount, "weekly" | "etaAt">,
	now: number,
) => {
	const stale = !weekly || now - Date.parse(weekly.observedAt) > STALE_MS;
	const eta = etaAt && !stale && Date.parse(etaAt) > now ? etaAt : null;
	return { stale, eta };
};

export const lastReading = (at: string, now: number) =>
	`last reading ${span(at, new Date(now).toISOString())} ago`;

export const burnScale = (range: LedgerAccount["range"], height: number, width: number) => {
	const from = Date.parse(range.from);
	const to = Date.parse(range.to);
	const end = to + WEEK_MS;
	return {
		from,
		to,
		end,
		x: (at: number) => (Math.min(Math.max(at - from, 0), end - from) / (end - from)) * width,
		y: (usedPercent: number) => (height * usedPercent) / 100,
	};
};

type Scale = ReturnType<typeof burnScale>;

const burnPath = (points: ReadonlyArray<WeeklyPoint>, { x, y }: Scale) =>
	points
		.map((point, index) => {
			const px = x(Date.parse(point.at)).toFixed(2);
			const py = y(point.usedPercent).toFixed(2);
			return !index || point.reset || point.gap ? `M${px} ${py}` : `H${px} V${py}`;
		})
		.join(" ");

export const BurnLines = <M>(
	h: Html.H<M>,
	account: Pick<LedgerAccount, "history" | "weekly">,
	scale: Scale,
	size: { readonly width: number; readonly height: number },
	eta: string | null,
) => {
	const { x, y, to, end } = scale;
	const { width, height } = size;
	const last = account.history.at(-1);
	const resetsAt = Date.parse(account.weekly?.resetsAt ?? "");
	const vertical = (name: string, at: number) =>
		h.line
			.key(name)
			.class(name)
			.attrs({ x1: String(x(at)), x2: String(x(at)), y1: "0", y2: String(height) });
	return [
		h.line
			.key("burn-base")
			.class("burn-base")
			.attrs({ x1: "0", x2: String(width), y1: String(height), y2: String(height) }),
		vertical("burn-now", to),
		resetsAt > to && resetsAt <= end ? vertical("burn-reset", resetsAt) : null,
		h.path.key("burn-line").class("burn-line").attr("d", burnPath(account.history, scale)),
		eta && last
			? h.line
					.key("burn-forecast")
					.class("burn-forecast")
					.attrs({
						x1: String(x(Date.parse(last.at))),
						y1: String(y(last.usedPercent)),
						x2: String(x(Date.parse(eta))),
						y2: String(height),
					})
			: null,
	];
};

export const BurnDot = <M>(
	h: Html.H<M>,
	last: WeeklyPoint | undefined,
	range: LedgerAccount["range"],
) => {
	if (!last) return null;
	const scale = burnScale(range, 100, 100);
	return h.span
		.class("burn-dot")
		.style({ left: `${scale.x(Date.parse(last.at))}%`, top: `${scale.y(last.usedPercent)}%` });
};
