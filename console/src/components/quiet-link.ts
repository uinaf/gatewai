import type { Html } from "effect/ui/html";

export const quietLink = <M>(h: Html.H<M>, href: string, message: M) =>
	h.a
		.attr("href", href)
		.on(
			"click",
			({ button, ctrl, meta, shift, alt }) =>
				button === 0 && !ctrl && !meta && !shift && !alt ? message : undefined,
			{ preventDefault: true },
		);
