import { type Config, ConfigProvider, Effect, Layer, Schema } from "effect";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import type { HttpClientRequest } from "effect/http";
import { expect, test, vi } from "vite-plus/test";

import { ManagementApi } from "#/server/management/api";
import { poolsOf } from "#/server/management/credential";
import authFiles from "#/server/management/fixtures/auth-files.json";
import usageQueue from "#/server/management/fixtures/usage-queue.json";
import { AuthFiles } from "#/server/management/schema";

interface Seen {
	readonly method: string;
	readonly url: string;
	readonly authorization: string | undefined;
	readonly body: string;
}

type Reply = { status: number; body?: unknown } | "unreachable" | "hang" | "partial";

const bodyText = (request: HttpClientRequest.HttpClientRequest) =>
	request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";

const upstream = (statusCode: number, body = "", header?: unknown): Reply => ({
	status: 200,
	body: { status_code: statusCode, body, header },
});

const harness = (
	pick: (request: HttpClientRequest.HttpClientRequest, url: URL) => Reply,
	env: Record<string, string>,
) => {
	const seen: Array<Seen> = [];
	const client = HttpClient.make((request, url) => {
		seen.push({
			method: request.method,
			url: url.toString(),
			authorization: request.headers.authorization,
			body: bodyText(request),
		});
		const reply = pick(request, url);
		if (reply === "hang") return Effect.never;
		if (reply === "partial") {
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new TextEncoder().encode('{"records":['));
				},
			});
			return Effect.succeed(
				HttpClientResponse.fromWeb(request, new Response(stream, { status: 200 })),
			);
		}
		if (reply === "unreachable") {
			return Effect.fail(
				new HttpClientError.HttpClientError({
					reason: new HttpClientError.TransportError({ request, description: "ECONNREFUSED" }),
				}),
			);
		}
		return Effect.succeed(
			HttpClientResponse.fromWeb(
				request,
				new Response(JSON.stringify(reply.body ?? {}), {
					status: reply.status,
					headers: { "content-type": "application/json" },
				}),
			),
		);
	});
	const layer = ManagementApi.layerNoDeps.pipe(
		Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
		Layer.provide(
			ConfigProvider.layer(
				ConfigProvider.fromUnknown({
					GATEWAI_MANAGEMENT_URL: "http://proxy.test/v8/management",
					GATEWAI_MANAGEMENT_KEY: "test-key",
					GATEWAI_MANAGEMENT_TIMEOUT: "50 millis",
					...env,
				}),
			),
		),
	);
	return { seen, layer };
};

const scripted = (replies: ReadonlyArray<Reply>, env: Record<string, string> = {}) => {
	const queue = [...replies];
	return harness(() => queue.shift() ?? { status: 500 }, env);
};

const run = <A, E>(
	layer: Layer.Layer<ManagementApi, Config.ConfigError>,
	use: (api: ManagementApi["Service"]) => Effect.Effect<A, E>,
) => Effect.flatMap(ManagementApi, use).pipe(Effect.provide(layer), Effect.exit, Effect.runPromise);

const xaiBilling = (
	creditUsagePercent?: number,
	onDemand?: { cap: number; used?: number },
	productUsage?: ReadonlyArray<{ product: string; usagePercent?: number }>,
) => ({
	status: 200,
	body: {
		status_code: 200,
		body: JSON.stringify({
			config: {
				currentPeriod: {
					type: "USAGE_PERIOD_TYPE_WEEKLY",
					start: "2026-09-13T17:40:10+00:00",
					end: "2026-09-20T17:40:10+00:00",
				},
				...(creditUsagePercent === undefined ? {} : { creditUsagePercent }),
				onDemandCap: { val: onDemand?.cap ?? 0 },
				...(onDemand?.used === undefined ? {} : { onDemandUsed: { val: onDemand.used } }),
				...(productUsage === undefined ? {} : { productUsage }),
			},
		}),
	},
});

const codexUsage = (usedPercent: number) => ({
	status: 200,
	body: {
		status_code: 200,
		body: JSON.stringify({
			user_id: "user-redacted",
			email: "codex-one@example.com",
			plan_type: "pro",
			rate_limit: {
				allowed: true,
				limit_reached: false,
				primary_window: {
					used_percent: usedPercent,
					limit_window_seconds: 604_800,
					reset_after_seconds: 165_820,
					reset_at: 1_789_808_978,
				},
				secondary_window: null,
			},
			additional_rate_limits: [{ limit_name: "GPT-5.3-Codex-Spark" }],
		}),
	},
});

const claudeUsage = (fiveHour: number) => ({
	status: 200,
	body: {
		status_code: 200,
		body: JSON.stringify({
			five_hour: { utilization: fiveHour, resets_at: "2026-09-18T12:00:00Z" },
		}),
	},
});

const claudeProfile: Reply = {
	status: 200,
	body: {
		status_code: 200,
		body: JSON.stringify({ organization: { subscription_created_at: "2026-09-07T06:13:26Z" } }),
	},
};

const scriptedPools = (queues: {
	authFiles?: Reply[];
	xai?: Reply[];
	codex?: Reply[];
	claude?: Reply[];
	profile?: Reply[];
}) => {
	const authQ = [...(queues.authFiles ?? [{ status: 200, body: authFiles }])];
	const xaiQ = [...(queues.xai ?? [])];
	const codexQ = [...(queues.codex ?? [])];
	const claudeQ = [...(queues.claude ?? [])];
	const profileQ = [...(queues.profile ?? [])];
	const take = (queue: Reply[]) => queue.shift() ?? upstream(502);
	return harness((request, url) => {
		const body = bodyText(request);
		if (url.pathname === "/v8/management/credentials") return take(authQ);
		if (url.pathname !== "/v8/management/requests/api-call") return { status: 404 };
		if (body.includes("oauth/profile")) return take(profileQ);
		if (body.includes("oauth/usage")) return take(claudeQ);
		if (body.includes("wham/usage")) return take(codexQ);
		if (body.includes("grok.com")) return take(xaiQ);
		return { status: 500 };
	}, {});
};

test("a read retries a transient failure, with the bearer key on the prefixed url", async () => {
	const { seen, layer } = scripted([{ status: 503 }, { status: 200, body: authFiles }]);
	const exit = await run(layer, (api) => api.authFiles);
	expect(exit._tag).toBe("Success");
	expect(seen).toHaveLength(2);
	expect(seen[0]).toMatchObject({
		method: "GET",
		url: "http://proxy.test/v8/management/credentials",
		authorization: "Bearer test-key",
	});
});

test("a stale v0 base URL fails before sending credentials", async () => {
	const { seen, layer } = scripted([{ status: 200, body: authFiles }], {
		GATEWAI_MANAGEMENT_URL: "http://proxy.test/v0/management",
	});
	expect((await run(layer, (api) => api.authFiles))._tag).toBe("Failure");
	expect(seen).toHaveLength(0);
});

test("v8 configuration, client keys, version and priority use their own wire formats", async () => {
	const config = {
		server: { "commercial-mode": true },
		observability: { logs: { "request-log": false } },
		access: { "api-keys": ["fixture"] },
	};
	const { seen, layer } = scripted([
		{ status: 200, body: { ...config, management: { ignored: true } } },
		{ status: 200, body: ["fixture"] },
		{ status: 200, body: { "latest-version": "v8.test" } },
		{ status: 200, body: { status: "ok" } },
	]);
	const exit = await run(layer, (api) =>
		Effect.all([api.config, api.apiKeys, api.latestVersion, api.setPriority("example.json", 3)]),
	);
	expect(exit._tag === "Success" && exit.value).toEqual([
		config,
		["fixture"],
		"v8.test",
		undefined,
	]);
	expect(seen.map(({ method, url }) => `${method} ${new URL(url).pathname}`)).toEqual([
		"GET /v8/management/config",
		"GET /v8/management/config/access/api-keys",
		"GET /v8/management/server/latest-version",
		"PATCH /v8/management/credentials/fields",
	]);
	expect(seen[3]?.body).toBe('{"name":"example.json","priority":3}');
});

test("xai quota comes from grok billing through api-call; a failed read leaves no window", async () => {
	const { seen, layer } = scriptedPools({ xai: [xaiBilling(1), upstream(502)] });
	const exit = await run(layer, (api) => api.pools);
	expect(exit._tag).toBe("Success");
	if (exit._tag !== "Success") return;
	const calls = seen.filter((s) => s.url.endsWith("/api-call") && s.body.includes("grok.com"));
	expect(calls).toHaveLength(2);
	expect(calls[0]?.method).toBe("POST");
	expect(calls[0]?.body).toContain("cli-chat-proxy.grok.com/v1/billing?format=credits");
	expect(calls[0]?.body).toContain("$TOKEN$");
	const xai = exit.value.credentials.filter((c) => c.provider === "xai");
	const windows = xai.map((c) => c.quota.windows.map((w) => [w.label, w.usedPercent, w.resetsAt]));
	expect(windows).toContainEqual([
		["weekly", 1, "2026-09-20T17:40:10.000Z"],
		["grokbuild", 0, null],
	]);
	expect(windows).toContainEqual([]);
	expect(xai.map((c) => c.quota.onDemand)).toEqual([null, null]);
});

test("xai product usage and on-demand spend are carried from the billing config", async () => {
	const { layer } = scriptedPools({
		xai: [
			xaiBilling(1, { cap: 5000, used: 1250 }, [{ product: "GrokBuild", usagePercent: 1 }]),
			xaiBilling(0, { cap: 3000 }, [{ product: "GrokBuild" }]),
		],
	});
	const exit = await run(layer, (api) => api.pools);
	expect(exit._tag).toBe("Success");
	if (exit._tag !== "Success") return;
	const xai = exit.value.credentials.filter((c) => c.provider === "xai");
	const quotas = xai.map((c) => [
		c.quota.windows.map((w) => [w.label, w.usedPercent]),
		c.quota.onDemand,
	]);
	expect(quotas).toContainEqual([
		[
			["weekly", 1],
			["grokbuild", 1],
		],
		{ usedCents: 1250, capCents: 5000 },
	]);
	expect(quotas).toContainEqual([
		[
			["weekly", 0],
			["grokbuild", 0],
		],
		{ usedCents: 0, capCents: 3000 },
	]);
});

test("codex quota comes from the chatgpt usage endpoint through api-call; a failed read keeps the header windows", async () => {
	const { seen, layer } = scriptedPools({ codex: [codexUsage(89), upstream(502)] });
	const exit = await run(layer, (api) => api.pools);
	expect(exit._tag).toBe("Success");
	if (exit._tag !== "Success") return;
	const calls = seen.filter((s) => s.url.endsWith("/api-call") && s.body.includes("wham/usage"));
	expect(calls).toHaveLength(2);
	expect(calls[0]?.body).toContain('"Chatgpt-Account-Id":"00000000-0000-4000-8000-000000000001"');
	expect(calls[0]?.body).toContain("$TOKEN$");
	const codex = exit.value.credentials.filter((c) => c.provider === "codex");
	const windows = codex.map((c) =>
		c.quota.windows.map((w) => [w.label, w.usedPercent, w.resetsAt]),
	);
	expect(windows).toContainEqual([["weekly", 89, "2026-09-19T09:09:38.000Z"]]);
	const fallback = codex.find((c) => c.name === "codex-two@example.com.json");
	expect(fallback?.quota.windows.length).toBeGreaterThan(0);
	expect(fallback?.quota.windows.map((w) => w.usedPercent)).not.toContain(89);
});

test("claude quota comes from the oauth usage endpoint through api-call; a failed read keeps the header windows", async () => {
	const { seen, layer } = scriptedPools({
		claude: [claudeUsage(45), upstream(502), upstream(502)],
	});
	const exit = await run(layer, (api) => api.pools);
	expect(exit._tag).toBe("Success");
	if (exit._tag !== "Success") return;
	const calls = seen.filter((s) => s.url.endsWith("/api-call") && s.body.includes("anthropic.com"));
	expect(calls.filter((s) => s.body.includes("oauth/usage"))).toHaveLength(3);
	expect(calls[0]?.body).toContain("api.anthropic.com/api/oauth/usage");
	expect(calls[0]?.body).toContain("$TOKEN$");
	expect(calls[0]?.body).toContain("oauth-2025-04-20");
	const headers = new Map(
		poolsOf(Schema.decodeUnknownSync(AuthFiles)(authFiles)).credentials.map((c) => [
			c.name,
			c.quota.windows,
		]),
	);
	const claude = exit.value.credentials.filter((c) => c.provider === "claude");
	const live = claude.filter((c) => c.quota.windows[0]?.usedPercent === 45);
	expect(live).toHaveLength(1);
	for (const c of claude.filter((c) => !live.includes(c))) {
		expect(c.quota.windows).toEqual(headers.get(c.name));
	}
});

test("a failed refresh keeps the successful observation time for every provider", async () => {
	const { layer } = scriptedPools({
		authFiles: Array.from({ length: 3 }, () => ({ status: 200, body: authFiles })),
		xai: [xaiBilling(1), xaiBilling(1)],
		codex: [codexUsage(20), codexUsage(20)],
		claude: [claudeUsage(10), claudeUsage(10), claudeUsage(10)],
	});
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		const start = Date.parse("2026-09-18T10:00:00Z");
		vi.setSystemTime(start);
		const result = await run(layer, (api) =>
			Effect.gen(function* () {
				const first = yield* api.pools;
				vi.setSystemTime(start + 60_000);
				const cached = yield* api.pools;
				vi.setSystemTime(start + 20 * 60_000);
				const failed = yield* api.pools;
				return [first, cached, failed];
			}),
		);
		expect(result._tag).toBe("Success");
		if (result._tag !== "Success") return;
		for (const pools of result.value) {
			expect(pools.credentials).toHaveLength(7);
			for (const account of pools.credentials) {
				expect(account.quota.observedAt).toBe(new Date(start).toISOString());
			}
		}
	} finally {
		vi.useRealTimers();
	}
});

test("provider usage reads are reused on the next pools poll", async () => {
	const { seen, layer } = scriptedPools({
		authFiles: [
			{ status: 200, body: authFiles },
			{ status: 200, body: authFiles },
		],
		xai: [xaiBilling(1), xaiBilling(1)],
		codex: [codexUsage(0), codexUsage(0)],
		claude: [claudeUsage(10), claudeUsage(10), claudeUsage(10)],
		profile: [claudeProfile, claudeProfile, claudeProfile],
	});
	const exit = await run(layer, (api) =>
		Effect.gen(function* () {
			const first = yield* api.pools;
			const second = yield* api.pools;
			return { first, second };
		}),
	);
	expect(exit._tag).toBe("Success");
	if (exit._tag !== "Success") return;
	expect(seen.filter((s) => s.url.endsWith("/credentials"))).toHaveLength(2);
	expect(seen.filter((s) => s.body.includes("oauth/usage"))).toHaveLength(3);
	expect(seen.filter((s) => s.body.includes("grok.com"))).toHaveLength(2);
	expect(seen.filter((s) => s.body.includes("wham/usage"))).toHaveLength(2);
	expect(seen.filter((s) => s.body.includes("oauth/profile"))).toHaveLength(3);
	expect(exit.value.second.credentials).toHaveLength(7);
	expect(
		exit.value.second.credentials
			.filter((c) => c.provider === "claude")
			.every((c) => c.renewsAt !== null && Date.parse(c.renewsAt) > Date.now()),
	).toBe(true);
});

test("failed provider reads back off instead of refetching every poll, honouring Retry-After", async () => {
	const mismatch = upstream(200, JSON.stringify({ rate_limit: "not a limit" }));
	const { seen, layer } = scriptedPools({
		authFiles: [
			{ status: 200, body: authFiles },
			{ status: 200, body: authFiles },
		],
		claude: [
			upstream(200, JSON.stringify({ five_hour: "not a window" })),
			upstream(429, "Rate limited.", { "Retry-After": "120" }),
			claudeUsage(10),
		],
		codex: [mismatch, mismatch],
	});
	const exit = await run(layer, (api) =>
		Effect.gen(function* () {
			yield* api.pools;
			yield* api.pools;
			return yield* api.usageReads;
		}),
	);
	expect(exit._tag).toBe("Success");
	if (exit._tag !== "Success") return;
	expect(seen.filter((s) => s.body.includes("oauth/usage"))).toHaveLength(3);
	expect(seen.filter((s) => s.body.includes("wham/usage"))).toHaveLength(2);
	const claude = exit.value.filter((read) => read.read === "claudeUsage");
	expect(claude.map((read) => read.outcome).sort()).toEqual(["limited", "miss", "ok"]);
	const wait = (outcome: string) => {
		const read = claude.find((r) => r.outcome === outcome);
		return read && Date.parse(read.nextAt) - Date.parse(read.at);
	};
	expect(wait("ok")).toBe(15 * 60 * 1000);
	expect(wait("limited")).toBe(120 * 1000);
	const codex = exit.value.filter((read) => read.read === "codexUsage");
	expect(codex.map((read) => [read.outcome, read.strikes])).toEqual([
		["miss", 1],
		["miss", 1],
	]);
});

test("a removed credential drops out of the usage reads; a proxy 5xx on api-call is a retried miss", async () => {
	const withoutClaude = {
		...authFiles,
		files: authFiles.files.filter((file) => file.provider !== "claude"),
	};
	const { seen, layer } = scriptedPools({
		authFiles: [
			{ status: 200, body: authFiles },
			{ status: 200, body: withoutClaude },
		],
		claude: [{ status: 502 }, { status: 502 }, { status: 502 }],
	});
	const exit = await run(layer, (api) =>
		Effect.gen(function* () {
			yield* api.pools;
			const before = yield* api.usageReads;
			yield* api.pools;
			return { before, after: yield* api.usageReads };
		}),
	);
	expect(exit._tag).toBe("Success");
	if (exit._tag !== "Success") return;
	const claudeBefore = exit.value.before.filter((read) => read.read === "claudeUsage");
	expect(new Set(claudeBefore.map((read) => read.outcome))).toEqual(new Set(["miss"]));
	expect(seen.filter((s) => s.body.includes("oauth/usage")).length).toBeGreaterThan(3);
	expect(exit.value.after.some((read) => read.read === "claudeUsage")).toBe(false);
});

test("a malformed durable batch fails as a whole without acknowledgement", async () => {
	const { seen, layer } = scripted([
		{
			status: 200,
			body: {
				records: [
					{
						...usageQueue[0],
						request_id: "45d32e8a-d012-4d75-a223-b5070cf9ec9a",
						client_hash: "a".repeat(64),
					},
					{},
				],
				storage_error: false,
			},
		},
	]);
	const exit = await run(layer, (api) => api.popUsage(2));
	expect(exit._tag).toBe("Failure");
	expect(seen).toHaveLength(1);
});

test("a lost reset response never repeats the mutation", async () => {
	const { seen, layer } = scripted(["unreachable", { status: 200, body: {} }]);
	const exit = await run(layer, (api) => api.resetQuota("fixture"));
	expect(exit._tag).toBe("Failure");
	expect(seen).toHaveLength(1);
});

test("usage-queue pops once and never retries", async () => {
	const { seen, layer } = scripted([{ status: 503 }, { status: 200, body: usageQueue }]);
	const exit = await run(layer, (api) => api.popUsage(50));
	expect(exit._tag).toBe("Failure");
	expect(seen).toHaveLength(1);
	expect(seen[0]?.url).toBe("http://proxy.test/v8/management/observability/usage/queue?count=50");
});

test("faults map to the four fault reasons, and the key never appears in them", async () => {
	const dumps: Array<string> = [];
	const reasonOf = async (reply: Reply) => {
		const { layer } = scripted([reply, reply, reply]);
		let reason = "ok";
		const exit = await run(layer, (api) =>
			api.authFiles.pipe(
				Effect.tapError((error) =>
					Effect.sync(() => {
						reason = error.reason;
					}),
				),
			),
		);
		dumps.push(JSON.stringify(exit));
		return reason;
	};
	expect(await reasonOf("unreachable")).toBe("unreachable");
	expect(await reasonOf({ status: 401 })).toBe("unauthorized");
	expect(await reasonOf({ status: 200, body: { nope: true } })).toBe("mismatch");
	expect(await reasonOf({ status: 404 })).toBe("status");
	expect(dumps.filter((dump) => dump.includes("Failure"))).toHaveLength(4);
	expect(dumps.filter((dump) => dump.includes("test-key"))).toEqual([]);
});

test("reset cooldown posts the documented body", async () => {
	const { seen, layer } = scripted([{ status: 200, body: { status: "ok", auth_index: "abc" } }]);
	const exit = await run(layer, (api) => api.resetQuota("abc"));
	expect(exit._tag).toBe("Success");
	expect(
		seen.map((call) => [
			call.method,
			call.url.replace("http://proxy.test/v8/management", ""),
			call.body,
		]),
	).toEqual([["POST", "/routing/cooldown/reset", '{"auth_index":"abc"}']]);
});

test("a partial usage response times out without a second destructive read", async () => {
	const { layer, seen } = scripted(["partial"]);
	const exit = await run(layer, (api) =>
		api.popUsage(500).pipe(
			Effect.catchTag("ManagementError", (error) => Effect.succeed(error.reason)),
			Effect.timeout("1 second"),
		),
	);
	expect(exit).toMatchObject({ _tag: "Success", value: "unreachable" });
	expect(seen).toHaveLength(1);
});

test("a hung gateway times out into unreachable on both clients", async () => {
	const reads = scripted(["hang", "hang", "hang"]);
	const read = await run(reads.layer, (api) =>
		api.authFiles.pipe(Effect.catchTag("ManagementError", (error) => Effect.succeed(error.reason))),
	);
	expect(read).toMatchObject({ _tag: "Success", value: "unreachable" });
	expect(reads.seen).toHaveLength(3);

	const pops = scripted(["hang"]);
	const pop = await run(pops.layer, (api) =>
		api
			.popUsage(1)
			.pipe(Effect.catchTag("ManagementError", (error) => Effect.succeed(error.reason))),
	);
	expect(pop).toMatchObject({ _tag: "Success", value: "unreachable" });
	expect(pops.seen).toHaveLength(1);
});

test("a missing key is an unauthorized fault, not a layer failure", async () => {
	const { seen, layer } = scripted([{ status: 200, body: authFiles }], {
		GATEWAI_MANAGEMENT_KEY: "",
	});
	const exit = await run(layer, (api) =>
		api.authFiles.pipe(Effect.catchTag("ManagementError", (error) => Effect.succeed(error.reason))),
	);
	expect(exit).toMatchObject({ _tag: "Success", value: "unauthorized" });
	expect(seen).toHaveLength(0);
});

test("a mismatch never quotes the body", async () => {
	const { layer } = scripted([{ status: 200, body: { files: [{ secret: "tok-123" }] } }]);
	const exit = await run(layer, (api) =>
		api.authFiles.pipe(
			Effect.catchTag("ManagementError", (error) => Effect.succeed(error.message)),
		),
	);
	expect(exit).toMatchObject({
		_tag: "Success",
		value: "response did not match the expected shape",
	});
});

test("a popped batch keeps its valid records", async () => {
	const [first] = usageQueue;
	const unsafeTokens = {
		...first,
		token_breakdown: {
			...first?.token_breakdown,
			input: { ...first?.token_breakdown?.input, uncached_tokens: 2 ** 53 },
		},
	};
	const { layer } = scripted([
		{ status: 200, body: [...usageQueue, { provider: 1 }, unsafeTokens] },
	]);
	const exit = await run(layer, (api) => api.popUsage(3));
	expect(exit._tag).toBe("Success");
	if (exit._tag === "Success") {
		expect(exit.value.records.map((record) => record.model)).toEqual(
			usageQueue.map((r) => r.model),
		);
	}
});

test("an unreadable key file is an unauthorized fault", async () => {
	const { seen, layer } = scripted([{ status: 200, body: authFiles }], {
		GATEWAI_MANAGEMENT_KEY: "",
		GATEWAI_MANAGEMENT_KEY_FILE: "/nonexistent/key",
	});
	const exit = await run(layer, (api) =>
		api.authFiles.pipe(
			Effect.catchTag("ManagementError", (error) => Effect.succeed(error.message)),
		),
	);
	expect(exit).toMatchObject({ _tag: "Success", value: "management key file could not be read" });
	expect(seen).toHaveLength(0);
});
