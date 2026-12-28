import type { Html } from "effect/ui/html";

import type { FaultReason } from "#/domain/views";

const TITLES: Record<FaultReason, (host: string) => string> = {
	unreachable: (host) => `cannot reach the gateway on ${host}.`,
	unauthorized: (host) => `the gateway on ${host} rejected the management key.`,
	mismatch: (host) => `the gateway on ${host} answered in a shape this console does not know.`,
	status: (host) => `the gateway on ${host} returned an error.`,
	internal: () => `the console failed before asking the gateway.`,
	render: () => `the console failed to render this page.`,
};

const HINTS: Record<FaultReason, string> = {
	unreachable: "the management api is not answering.",
	unauthorized: "check the mounted key against the proxy config.",
	mismatch:
		"a proxy upgrade probably changed the management api. pin the version or update the schema.",
	status: "the proxy answered with a non-2xx status.",
	internal: "database or configuration failed to initialise; see the server log.",
	render: "retry, and if it repeats, the server log has the stack.",
};

export const Fault = <M>(
	h: Html.H<M>,
	options: {
		readonly reason: FaultReason;
		readonly message: string;
		readonly host: string;
		readonly retry: M;
		readonly pending: boolean;
	},
) =>
	h.section.class("fault", "u-panel", "u-ticks").children(
		h.span.class("u-label").children("fault"),
		h.h2(TITLES[options.reason](options.host)),
		h.p.class("fault-hint").children(HINTS[options.reason]),
		h.div
			.class("u-log")
			.children(
				h.div
					.class("row")
					.attr("data-err", "")
					.children(
						h.span.class("lv").children("error"),
						h.span.class("msg").children(options.message),
					),
			),
		h.div.class("fault-actions").children(
			h.button
				.class("u-btn", "u-btn--primary")
				.attr("type", "button")
				.disabled(options.pending)
				.on("click", options.retry)
				.children(options.pending ? "retrying…" : "retry now"),
		),
	);
