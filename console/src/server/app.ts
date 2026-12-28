import { Config, Effect, Layer, Option } from "effect";
import { FetchHttpClient } from "effect/http";

import { Database } from "#/server/database";
import { Collector } from "#/server/ledger/collector";
import { ManagementApi } from "#/server/management/api";
import { collectMetrics, metricsHost, metricsServer } from "#/server/metrics";

const Services = Layer.merge(Database, ManagementApi.layer);

export type AppServices = Layer.Success<typeof Services>;

const Metrics = Layer.effectDiscard(
	Effect.gen(function* () {
		const address = yield* Config.option(Config.String("GATEWAI_METRICS_HOST"));
		if (Option.isNone(address)) return;
		const host = metricsHost(address.value);
		const cached = yield* Effect.cachedWithTTL(collectMetrics, "30 seconds");
		const run = Effect.runPromiseWith(yield* Effect.context<AppServices>());
		yield* Effect.acquireRelease(
			Effect.sync(() => {
				const server = metricsServer(() => run(cached));
				server.on("error", () => console.error("metrics listener failed"));
				server.listen(8321, host);
				return server;
			}),
			(server) => Effect.sync(() => server.close()),
		);
	}),
);

export const App = Layer.mergeAll(
	Services,
	Collector.pipe(Layer.provide(Layer.merge(Services, FetchHttpClient.layer))),
	Metrics.pipe(Layer.provide(Services)),
);
