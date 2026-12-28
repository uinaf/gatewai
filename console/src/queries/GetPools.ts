import { Duration, Effect, Layer } from "effect";
import { Query } from "effect/ui";

import { PoolsLoaded, ViewError } from "#/domain/views";
import { POOLS_REFETCH_MS } from "#/domain/windows";
import { ConsoleApi } from "#/services/ConsoleApi";

export class GetPools extends Query.Service<GetPools>()("console/GetPools", {
	success: PoolsLoaded,
	error: ViewError,
	staleTime: "15 seconds",
	refetchInterval: Duration.millis(POOLS_REFETCH_MS),
}) {
	static readonly layer = this.toLayer(Effect.map(ConsoleApi, (api) => () => api.pools)).pipe(
		Layer.provide(ConsoleApi.layerHttp),
	);
}
