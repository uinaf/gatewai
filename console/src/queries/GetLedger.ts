import { Effect, Layer } from "effect";
import { Query } from "effect/ui";

import { LedgerLoaded, LedgerQuery, ViewError } from "#/domain/views";
import { ConsoleApi } from "#/services/ConsoleApi";

export class GetLedger extends Query.Service<GetLedger>()("console/GetLedger", {
	args: LedgerQuery.fields,
	success: LedgerLoaded,
	error: ViewError,
	staleTime: "15 seconds",
	refetchInterval: "60 seconds",
}) {
	static readonly layer = this.toLayer(
		Effect.map(ConsoleApi, (api) => (query) => api.ledger(query)),
	).pipe(Layer.provide(ConsoleApi.layerHttp));
}
