import { Effect, Layer, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { Router } from "effect/ui";
import { HtmlServer } from "effect/ui/html";
import { afterEach, expect, test, vi } from "vite-plus/test";

import { App } from "#/App";
import { ConsoleApi } from "#/services/ConsoleApi";
import { AppRoute } from "#/routes";
import { ViewError } from "#/domain/views";

const clientAnswering = (onRequest: (url: string) => Response) =>
	Layer.succeed(
		HttpClient.HttpClient,
		HttpClient.make((request) =>
			Effect.succeed(HttpClientResponse.fromWeb(request, onRequest(request.url))),
		),
	);

test.each(["/", "/ledger?preset=24h", "/alerts?page=2"])(
	"the server renders %s from skeletons without asking the API",
	async (url) => {
		const requested: Array<string> = [];
		const rendered = await Effect.runPromise(
			HtmlServer.renderToHtml(App, Router.props(AppRoute), { budget: "200 millis" }).pipe(
				Effect.provide(Router.static({ routes: AppRoute, url })),
				Effect.provide(
					clientAnswering((request) => {
						requested.push(request);
						return new Response("{}");
					}),
				),
			),
		);
		expect(requested).toEqual([]);
		expect(rendered.failures).toEqual([]);
		expect(rendered.html).toContain(">gatewai<");
		expect(rendered.html).toMatch(/u-skeleton/);
	},
);

afterEach(() => {
	vi.unstubAllGlobals();
});

const fault = { host: "fixture", operator: null, fetchedAt: "2026-09-25T12:00:00Z" };

test.each([
	{
		name: "pools",
		body: {
			...fault,
			operator: "operator",
			result: { ok: false, reason: "unauthorized", message: "management key rejected" },
		},
		read: (api: ConsoleApi["Service"]): Effect.Effect<unknown, ViewError> => api.pools,
		expected: { operator: "operator", reason: "unauthorized", message: "management key rejected" },
	},
	{
		name: "ledger",
		body: { ...fault, ok: false, message: "ledger unavailable" },
		read: (api: ConsoleApi["Service"]): Effect.Effect<unknown, ViewError> =>
			api.ledger({ preset: "7d" }),
		expected: { operator: null, reason: "internal", message: "ledger unavailable" },
	},
	{
		name: "alerts",
		body: { ...fault, ok: false, message: "alerts unavailable" },
		read: (api: ConsoleApi["Service"]): Effect.Effect<unknown, ViewError> => api.alerts(1),
		expected: { operator: null, reason: "internal", message: "alerts unavailable" },
	},
])("a $name fault reaches the page as a ViewError with its gateway context", async (row) => {
	vi.stubGlobal("location", new URL("http://localhost/"));
	const error = await Effect.runPromise(
		Effect.flatMap(ConsoleApi, (api) => Effect.flip(row.read(api))).pipe(
			Effect.provide(
				ConsoleApi.layerHttp.pipe(Layer.provide(clientAnswering(() => Response.json(row.body)))),
			),
		),
	);
	expect(Schema.is(ViewError)(error)).toBe(true);
	expect(error).toMatchObject({ host: "fixture", ...row.expected });
});
