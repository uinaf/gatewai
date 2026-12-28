import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

export const QueryStatus = <M>(
	h: Html.H<M>,
	options: {
		readonly fetching: boolean;
		readonly loading: boolean;
		readonly error: string | null;
		readonly retry: M;
	},
) =>
	h.div
		.class("query-status", "u-meta")
		.attrs({ role: "status", "aria-live": "polite" })
		.children(
			options.error !== null
				? [
						h.span
							.class("query-status-error")
							.attr("title", options.error)
							.children(`update failed. ${options.error}`),
						h.button
							.class("u-btn", "u-btn--sm")
							.attr("type", "button")
							.disabled(options.fetching)
							.on("click", options.retry)
							.children(options.fetching ? "retrying…" : "retry"),
					]
				: options.fetching
					? "updating…"
					: options.loading
						? h.span.class("visually-hidden").children("loading…")
						: null,
		);

export const Refetching = <M, C extends View.Children<M>>(
	h: Html.H<M>,
	busy: boolean,
	children: C,
) =>
	h.div
		.class("refetching")
		.attrs({
			"data-busy": busy ? "" : undefined,
			"aria-busy": busy ? "true" : "false",
			inert: busy ? "" : undefined,
		})
		.children(children);
