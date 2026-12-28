import type { Html } from "effect/ui/html";

import { ProviderMark } from "#/components/marks";

export const Identity = <M>(h: Html.H<M>, provider: string, name: string, label: string) =>
	h.span
		.class("tile-identity")
		.children(ProviderMark(h, provider), h.span.children(name, h.small(label)));

export const Reading = <M>(
	h: Html.H<M>,
	value: number | null,
	options: { readonly empty?: boolean; readonly quiet?: boolean } = {},
) =>
	h.span
		.class("tile-reading")
		.attrs({
			"data-empty": options.empty ? "" : undefined,
			"data-quiet": options.quiet ? "" : undefined,
		})
		.children(
			h.strong(value === null ? "—" : String(Math.round(value))),
			value === null ? null : h.small("%"),
		);

export const TilesSkeleton = <M>(h: Html.H<M>, label: string) =>
	h.div
		.class("tiles", "u-ticks")
		.attrs({ "aria-busy": "true", "aria-label": label })
		.children(
			h.div.class("tiles-grid").children(
				Array.from({ length: 6 }, (_, index) =>
					h.div
						.key(String(index))
						.class("tile")
						.attr("aria-hidden", "true")
						.children(
							h.span.class("u-skeleton", "u-skeleton--text").style({ width: "50%" }),
							h.span.class("u-skeleton", "u-skeleton--stat", "tile-skeleton"),
							h.span.class("u-skeleton", "u-skeleton--text").style({ width: "80%" }),
						),
				),
			),
		);
