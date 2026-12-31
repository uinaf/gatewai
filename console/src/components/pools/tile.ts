import { Effect, Layer, Schema } from "effect";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { lastReading } from "#/components/burn";
import { Identity, Reading } from "#/components/tile";
import { bankedExpiry, pastReset, poolLimits, primaryWindow } from "#/domain/pools";
import { stamp, until } from "#/domain/time";
import { Credential } from "#/domain/views";
import { isLongWindow, windowKind } from "#/domain/windows";
import { GetPools } from "#/queries/GetPools";
import { AppRoute } from "#/routes";
import { ConsoleApi } from "#/services/ConsoleApi";

type Credential = typeof Credential.Type;

const footnote = (credential: Credential, now: number): string | null => {
	const cooldown = credential.cooldowns[0];
	if (credential.status === "cooling") {
		const left = until(cooldown?.until ?? null, now);
		return [cooldown?.model, left && left !== "now" ? `cooling for ${left}` : "cooling down"]
			.filter(Boolean)
			.join(" · ");
	}
	if (credential.status === "disabled") return "disabled";
	if (credential.status === "limited") return credential.statusMessage ?? "rate limited";
	if (credential.status === "error") return credential.statusMessage ?? "gateway reports an error";
	return null;
};

const shortLabel = (label: string) =>
	windowKind(label) === "session" ? "session" : label.replace(/^weekly /, "");

const PoolTileMessage = UiSchema.TaggedEnum({
	ClickedReset: {},
	ClickedCancel: {},
	PressedKey: { key: Schema.String },
	SucceededReset: {},
	FailedReset: { message: Schema.String },
});

class ResetCooldown extends Command.Service<ResetCooldown>()("console/ResetCooldown", {
	args: { authIndex: Schema.String },
	success: PoolTileMessage,
	invalidates: () => [GetPools],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			ConsoleApi,
			(api) =>
				({ authIndex }: { readonly authIndex: string }) =>
					api.resetCooldown(authIndex).pipe(
						Effect.map((result) =>
							result.ok
								? PoolTileMessage.SucceededReset()
								: PoolTileMessage.FailedReset({ message: result.message }),
						),
						Effect.catchCause(() =>
							Effect.succeed(
								PoolTileMessage.FailedReset({ message: "the console failed to send it" }),
							),
						),
					),
		),
	);
}

const Outcome = Schema.NullOr(
	Schema.Struct({ kind: Schema.Literals(["ok", "failed"]), text: Schema.String }),
);

const Reset = Schema.Union([
	Schema.TaggedStruct("Idle", { outcome: Outcome }),
	Schema.TaggedStruct("Confirming", { outcome: Outcome }),
	Schema.TaggedStruct("Resetting", {}),
]);
type Reset = typeof Reset.Type;

const idle = (outcome: typeof Outcome.Type): Reset => ({ _tag: "Idle", outcome });
const settle = (reset: Reset): Reset => (reset._tag === "Confirming" ? idle(reset.outcome) : reset);

export const PoolTile = Html.component({
	name: "PoolTile",
	props: Schema.Struct({ credential: Credential, now: Schema.Number }),
	model: Schema.Struct({ reset: Reset }),
	message: PoolTileMessage,
}).make({
	init: () => ({ reset: idle(null) }),
	onPropsChange: (props, previous) =>
		props.credential.authIndex !== previous.credential.authIndex ||
		props.credential.status !== previous.credential.status
			? PoolTileMessage.ClickedCancel()
			: undefined,
	update: {
		ClickedReset: ($) => {
			const { reset } = $.model;
			if (reset._tag === "Resetting") return $.model;
			if (reset._tag === "Idle")
				return $.evolve({ reset: { _tag: "Confirming", outcome: reset.outcome } });
			return $.evolve({ reset: { _tag: "Resetting" } }).run(
				ResetCooldown.make({ authIndex: $.props.credential.authIndex }),
			);
		},
		ClickedCancel: ($) => $.evolve({ reset: settle }),
		PressedKey: ($, { key }) => (key === "Escape" ? $.evolve({ reset: settle }) : $.model),
		SucceededReset: ($) => $.evolve({ reset: idle({ kind: "ok", text: "cooldown reset" }) }),
		FailedReset: ($, { message }) =>
			$.evolve({ reset: idle({ kind: "failed", text: `reset failed: ${message}` }) }),
	},
	view: (h, model) => {
		const { credential, now } = h.props;
		const { reset } = model;
		const { quota } = credential;
		const pending = reset._tag === "Resetting" || h.isRunning(ResetCooldown);
		const confirming = reset._tag === "Confirming";
		const outcome = reset._tag === "Resetting" ? null : reset.outcome;
		const cooling = credential.status === "cooling";
		const note = pending ? "resetting cooldown…" : (outcome?.text ?? footnote(credential, now));
		const failure =
			!pending &&
			(outcome ? outcome.kind === "failed" : credential.status !== "active" && !cooling);
		const primary = primaryWindow(credential);
		const old = poolLimits(quota, now).stale || pastReset(primary ?? undefined, now);
		const others = quota.windows.filter((window) => window !== primary);
		const left = primary ? 100 - primary.usedPercent : null;
		const expiry = bankedExpiry(quota.bankedResets, now);
		const pressedKey = ({ key }: { readonly key: string }) => PoolTileMessage.PressedKey({ key });
		return h.article
			.class("tile")
			.attrs({
				"data-stale": old ? "" : undefined,
				"aria-busy": pending ? "true" : undefined,
			})
			.children(
				h.a
					.class("tile-link")
					.attr("href", AppRoute.Ledger.href({ search: { credential: credential.name } }))
					.children(Identity(h, credential.provider, credential.provider, credential.label)),
				primary
					? [
							h.div.class("tile-row").children(
								Reading(h, left, { empty: left === 0, quiet: old }),
								h.span
									.class("tile-aside")
									.attr("title", primary.resetsAt ? `resets ${stamp(primary.resetsAt)}` : undefined)
									.children(
										h.span.class("visually-hidden").children(" left, resets in "),
										isLongWindow(primary.label) ? "" : `${shortLabel(primary.label)} · `,
										pastReset(primary, now) ? "" : until(primary.resetsAt, now),
									),
							),
							h.div
								.class("tile-track")
								.attr("aria-hidden", "true")
								.children(
									h.span
										.attr("data-provider", credential.provider)
										.style({ width: `${left ?? 0}%` }),
								),
						]
					: h.p.class("tile-foot").children("quota not reported"),
				note
					? h.p
							.class("tile-foot")
							.attrs({
								role: outcome?.kind === "failed" ? "alert" : "status",
								"data-failure": failure ? "" : undefined,
							})
							.children(note)
					: null,
				cooling
					? h.div.class("tile-actions").children(
							h.button
								.class("u-btn", "u-btn--sm")
								.attrs({
									type: "button",
									"aria-disabled": pending ? "true" : undefined,
									"aria-label": `${confirming ? "confirm reset cooldown" : "reset cooldown"} for ${credential.label}`,
								})
								.on("keydown", pressedKey)
								.on("click", PoolTileMessage.ClickedReset())
								.children(confirming ? "confirm reset" : "reset cooldown"),
							confirming
								? h.button
										.class("tile-cancel")
										.attr("type", "button")
										.on("keydown", pressedKey)
										.on("click", PoolTileMessage.ClickedCancel())
										.children("cancel")
								: null,
						)
					: null,
				old && quota.observedAt
					? h.p.class("tile-foot").children(lastReading(quota.observedAt, now))
					: !note && others.length > 0
						? h.p.class("tile-foot", "tile-limits").children(
								others.map((window) =>
									h.span
										.key(window.label)
										.attr("data-empty", window.usedPercent === 100 ? "" : undefined)
										.children(`${shortLabel(window.label)} `, h.b(`${100 - window.usedPercent}%`)),
								),
							)
						: null,
				expiry
					? h.p
							.class("tile-foot", "tile-expiry")
							.attr("title", stamp(expiry))
							.children(`reset expires in ${until(expiry, now)}`)
					: null,
			);
	},
});

export const ResetCooldownLive = ResetCooldown.layer.pipe(Layer.provide(ConsoleApi.layerHttp));
