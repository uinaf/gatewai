import { Effect, Layer } from "effect";
import { Query } from "effect/ui";

import { FiringCount } from "#/domain/views";
import { ConsoleApi } from "#/services/ConsoleApi";

export class GetFiringCount extends Query.Service<GetFiringCount>()("console/GetFiringCount", {
	success: FiringCount,
	staleTime: "15 seconds",
	refetchInterval: "30 seconds",
}) {
	static readonly layer = this.toLayer(Effect.map(ConsoleApi, (api) => () => api.firing)).pipe(
		Layer.provide(ConsoleApi.layerHttp),
	);
}
