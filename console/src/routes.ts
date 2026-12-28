import { Effect, Schema } from "effect";
import { Route } from "effect/ui";

import { Preset } from "#/domain/views";

export const AppRoute = Route.union({
	Pools: Route.make("/"),
	Ledger: Route.make("/ledger", {
		search: {
			preset: Preset.pipe(Schema.withDecodingDefaultKey(Effect.succeed("7d" as const))),
			credential: Schema.optional(Schema.String),
		},
	}),
	Alerts: Route.make("/alerts", {
		search: {
			page: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(
				Schema.withDecodingDefaultKey(Effect.succeed(1)),
			),
		},
	}),
	NotFound: Route.make("/*"),
});
export type AppRoute = typeof AppRoute.Type;
