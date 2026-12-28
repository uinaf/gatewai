import { Effect, Layer, Schema } from "effect";
import { Query } from "effect/ui";

import { AlertsLoaded, ViewError } from "#/domain/views";
import { ConsoleApi } from "#/services/ConsoleApi";

export class GetAlerts extends Query.Service<GetAlerts>()("console/GetAlerts", {
	args: { page: Schema.Number },
	success: AlertsLoaded,
	error: ViewError,
	staleTime: "15 seconds",
	refetchInterval: "30 seconds",
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			ConsoleApi,
			(api) =>
				({ page }) =>
					api.alerts(page),
		),
	).pipe(Layer.provide(ConsoleApi.layerHttp));
}
