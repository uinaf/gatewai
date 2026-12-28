import { Cause, Effect, Layer } from "effect";
import { HttpEffect, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { HttpApiBuilder, HttpApiError } from "effect/http-api";

import { NoStore, SameOrigin, ViewsApi } from "#/domain/api";
import type { AppServices } from "#/server/app";
import { health } from "#/server/health";
import { alertsView, firingCount } from "#/server/views/alerts";
import { ledgerView } from "#/server/views/ledger";
import { poolsView, resetCooldown } from "#/server/views/pools";

const noStore = { "cache-control": "no-store" };

const operatorOf = (request: HttpServerRequest.HttpServerRequest) =>
	request.headers["tailscale-user-login"] ?? null;

const fault = (message: string) => ({
	ok: false as const,
	host: "unknown",
	operator: null,
	fetchedAt: new Date().toISOString(),
	message,
});

const poolsFault = (operator: string | null) => ({
	host: "unknown",
	operator,
	fetchedAt: new Date().toISOString(),
	result: {
		ok: false as const,
		reason: "internal" as const,
		message: "console failed before asking the gateway",
	},
});

const orFault =
	(label: string) =>
	<A, B, E, R>(effect: Effect.Effect<A, E, R>, fallback: () => B): Effect.Effect<A | B, never, R> =>
		effect.pipe(
			Effect.catchCause((cause) =>
				Effect.logError(`${label}: failed`, Cause.pretty(cause)).pipe(Effect.as(fallback())),
			),
		);

const SameOriginLive = Layer.succeed(SameOrigin, (httpEffect) =>
	Effect.gen(function* () {
		const request = yield* HttpServerRequest.HttpServerRequest;
		const site = request.headers["sec-fetch-site"];
		const type = request.headers["content-type"] ?? "";
		const json = type.split(";")[0]?.trim().toLowerCase() === "application/json";
		if (!json || (site !== undefined && site !== "same-origin")) {
			return yield* new HttpApiError.Forbidden();
		}
		return yield* httpEffect;
	}),
);

const ViewHandlers = HttpApiBuilder.group(ViewsApi, "views", (handlers) =>
	Effect.map(Effect.context<AppServices>(), (services) => {
		const run =
			(label: string) =>
			<A, B, E>(effect: Effect.Effect<A, E, AppServices>, fallback: () => B) =>
				orFault(label)(effect, fallback).pipe(Effect.provideContext(services));
		return handlers.handleAll({
			pools: ({ request }) => {
				const operator = operatorOf(request);
				return run("pools")(poolsView(operator), () => poolsFault(operator));
			},
			resetCooldown: ({ payload }) =>
				run("reset cooldown")(resetCooldown(payload.authIndex), () => ({
					ok: false as const,
					reason: "internal" as const,
					message: "console failed before asking the gateway",
				})),
			ledger: ({ query, request }) =>
				run("ledger")(ledgerView(query, operatorOf(request)), () =>
					fault("console failed before reading the ledger"),
				),
			alerts: ({ query, request }) =>
				run("alerts")(alertsView(query.page, operatorOf(request)), () =>
					fault("console failed before reading the alerts"),
				),
			firing: () => run("alerts firing")(firingCount, () => null),
		});
	}),
);

const NoStoreLive = Layer.succeed(NoStore, (httpEffect) =>
	Effect.andThen(
		HttpEffect.appendPreResponseHandler((_, response) =>
			Effect.succeed(HttpServerResponse.setHeaders(response, noStore)),
		),
		httpEffect,
	),
);

const PlainRoutes = HttpRouter.use((router) =>
	Effect.gen(function* () {
		const services = yield* Effect.context<AppServices>();
		const get = (
			path: `/${string}`,
			handler: (
				request: HttpServerRequest.HttpServerRequest,
			) => Effect.Effect<HttpServerResponse.HttpServerResponse, unknown, AppServices>,
		) =>
			router.add("GET", path, (request) =>
				handler(request).pipe(
					Effect.catchCause((cause) =>
						Effect.logError(`${path}: failed`, Cause.pretty(cause)).pipe(
							Effect.as(HttpServerResponse.text("internal error", { status: 500 })),
						),
					),
					Effect.provideContext(services),
				),
			);

		yield* get("/healthz", () =>
			Effect.map(health, (result) =>
				HttpServerResponse.jsonUnsafe(result, {
					status: result.ok ? 200 : 503,
					headers: noStore,
				}),
			),
		);

		yield* get("/api/pools", (request) =>
			Effect.map(
				orFault("pools")(poolsView(operatorOf(request), false), () => poolsFault(null)),
				({ result }) =>
					HttpServerResponse.jsonUnsafe(result.ok ? { ok: true, ...result.pools } : result, {
						status: result.ok ? 200 : result.reason === "internal" ? 500 : 502,
						headers: noStore,
					}),
			),
		);
	}),
);

export const ApiRoutes = Layer.mergeAll(
	PlainRoutes,
	HttpApiBuilder.layer(ViewsApi).pipe(
		Layer.provide(ViewHandlers),
		Layer.provide([SameOriginLive, NoStoreLive]),
	),
);
