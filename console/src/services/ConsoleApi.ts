import { Context, Effect, Layer } from "effect";
import { HttpApiClient } from "effect/http-api";

import { ViewsApi } from "#/domain/api";
import {
	type ActionResult,
	type AlertsLoaded,
	type LedgerLoaded,
	type LedgerQuery,
	type PoolsLoaded,
	ViewError,
} from "#/domain/views";

const unreachable = (error: unknown) =>
	new ViewError({
		host: "",
		operator: null,
		reason: "unreachable",
		message:
			error instanceof Error && error.message !== "" ? error.message : "the console did not answer",
	});

const faultOf = (view: { host: string; operator: null; message: string }) =>
	new ViewError({ ...view, reason: "internal" });

export class ConsoleApi extends Context.Service<
	ConsoleApi,
	{
		readonly pools: Effect.Effect<PoolsLoaded, ViewError>;
		ledger(query: LedgerQuery): Effect.Effect<LedgerLoaded, ViewError>;
		alerts(page: number): Effect.Effect<AlertsLoaded, ViewError>;
		readonly firing: Effect.Effect<number | null>;
		resetCooldown(authIndex: string): Effect.Effect<ActionResult>;
	}
>()("console/ConsoleApi") {
	static readonly layerHttp = Layer.effect(
		ConsoleApi,
		Effect.gen(function* () {
			const { views } = yield* HttpApiClient.make(ViewsApi);

			const pools = views.pools().pipe(
				Effect.mapError(unreachable),
				Effect.flatMap((view) =>
					view.result.ok
						? Effect.succeed({ ...view, result: view.result })
						: Effect.fail(
								new ViewError({
									host: view.host,
									operator: view.operator,
									reason: view.result.reason,
									message: view.result.message,
								}),
							),
				),
			);

			const ledger = (query: LedgerQuery) =>
				views.ledger({ query }).pipe(
					Effect.mapError(unreachable),
					Effect.flatMap((view) => (view.ok ? Effect.succeed(view) : Effect.fail(faultOf(view)))),
				);

			const alerts = (page: number) =>
				views.alerts({ query: { page } }).pipe(
					Effect.mapError(unreachable),
					Effect.flatMap((view) => (view.ok ? Effect.succeed(view) : Effect.fail(faultOf(view)))),
				);

			const firing = views.firing().pipe(Effect.orElseSucceed(() => null));

			const resetCooldown = (authIndex: string) =>
				views.resetCooldown({ payload: { authIndex } }).pipe(
					Effect.orElseSucceed((): ActionResult => ({
						ok: false,
						reason: "unreachable",
						message: "the console did not answer",
					})),
				);

			return ConsoleApi.of({ pools, ledger, alerts, firing, resetCooldown });
		}),
	);
}
