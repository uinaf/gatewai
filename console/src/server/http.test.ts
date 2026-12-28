import { join } from "node:path";

import { ConfigProvider, Effect, Layer } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApi } from "effect/http-api";
import { afterEach, expect, test } from "vite-plus/test";

import { SameOrigin, ViewsApi } from "#/domain/api";
import { Database } from "#/server/database";
import { ApiRoutes } from "#/server/http";
import { ManagementApi } from "#/server/management/api";
import { tempDir } from "#/server/temp-dir";

const resets: Array<string> = [];

const server = () =>
	HttpRouter.toWebHandler(
		ApiRoutes.pipe(
			Layer.provide(
				Layer.mergeAll(
					HttpServer.layerServices,
					Database.pipe(
						Layer.provide(
							ConfigProvider.layer(
								ConfigProvider.fromUnknown({
									GATEWAI_DB_PATH: join(tempDir("gatewai-console-"), "test.sqlite"),
								}),
							),
						),
					),
					Layer.mock(ManagementApi)({
						resetQuota: (authIndex) =>
							Effect.sync(() => {
								resets.push(authIndex);
								return { status: "ok" };
							}),
					}),
				),
			),
		),
		{ disableLogger: true },
	);

const reset = (headers: Record<string, string>, body: string) =>
	new Request("http://console.test/api/views/pools/reset-cooldown", {
		method: "POST",
		headers,
		body,
	});

afterEach(() => {
	resets.length = 0;
});

test.each([
	{
		name: "a cross-site form post",
		headers: { "content-type": "text/plain", "sec-fetch-site": "cross-site" },
	},
	{ name: "a text/plain body", headers: { "content-type": "text/plain" } },
	{
		name: "a cross-site JSON post",
		headers: { "content-type": "application/json", "sec-fetch-site": "cross-site" },
	},
])("reset cooldown refuses $name without asking the gateway", async ({ headers }) => {
	const { handler, dispose } = server();
	const response = await handler(reset(headers, '{"authIndex":"a1","x":"="}'));
	await dispose();
	expect(response.status).toBe(403);
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(resets).toEqual([]);
});

test("reset cooldown runs for the console's own JSON post", async () => {
	const { handler, dispose } = server();
	const response = await handler(
		reset(
			{ "content-type": "application/json", "sec-fetch-site": "same-origin" },
			'{"authIndex":"a1"}',
		),
	);
	await dispose();
	expect(response.status).toBe(200);
	expect(resets).toEqual(["a1"]);
});

test("every non-GET ViewsApi endpoint carries SameOrigin middleware", () => {
	const unprotected: Array<string> = [];
	let mutating = 0;
	HttpApi.reflect(ViewsApi, {
		onGroup: () => {},
		onEndpoint: ({ endpoint, middleware }) => {
			if (endpoint.method !== "GET") {
				mutating += 1;
				if (![...middleware].some((entry) => entry.key === SameOrigin.key)) {
					unprotected.push(`${endpoint.method} ${endpoint.path}`);
				}
			}
		},
	});
	expect(mutating).toBeGreaterThan(0);
	expect(unprotected).toEqual([]);
});
