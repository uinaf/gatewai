import { readFileSync } from "node:fs";

import {
	Cause,
	Config,
	ConfigProvider,
	Context,
	Duration,
	Effect,
	Layer,
	Option,
	Redacted,
	Schedule,
	Schema,
	flow,
} from "effect";
import {
	FetchHttpClient,
	HttpClient,
	HttpClientError,
	HttpClientRequest,
	HttpClientResponse,
} from "effect/http";

import {
	CLAUDE_HEADERS,
	CLAUDE_USAGE_TTL_MS,
	CLAUDE_USAGE_URL,
	ClaudeUsage,
	withClaudeUsage,
} from "#/server/management/claude";
import {
	CODEX_USAGE_URL,
	CodexUsage,
	codexHeaders,
	withCodexUsage,
} from "#/server/management/codex";
import { type Pools, poolsOf } from "#/server/management/credential";
import { readExternalCredentials, withExternalCredentials } from "#/server/management/external";
import {
	CLAUDE_PROFILE_TTL_MS,
	CLAUDE_PROFILE_URL,
	ClaudeProfile,
	withRenewals,
} from "#/server/management/subscription";
import {
	headerValue,
	isFresh,
	type LiveSlot,
	type Observation,
	remember,
	retryAfterMs,
	type UsageRead,
} from "#/server/management/live-read";
import { XAI_BILLING_URL, XAI_HEADERS, XaiBilling, withXaiBilling } from "#/server/management/xai";
import {
	ApiKeys,
	AuthFiles,
	Delivery,
	LatestVersion,
	PatchFieldsResponse,
	ProxyConfig,
	QueueStatus,
	ResetQuotaResponse,
	UsageQueue,
	UsageRecord,
} from "#/server/management/schema";
import { managementUrl } from "#/server/management/url";

const ApiCallResponse = Schema.Struct({
	status_code: Schema.Number,
	body: Schema.String,
	header: Schema.optional(Schema.Unknown),
});
const decodeXaiBilling = Schema.decodeUnknownOption(XaiBilling);
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const decodeCodexUsage = Schema.decodeUnknownOption(CodexUsage);
const decodeClaudeUsage = Schema.decodeUnknownOption(ClaudeUsage);
const decodeClaudeProfile = Schema.decodeUnknownOption(ClaudeProfile);

const decodeUsageRecord = Schema.decodeUnknownResult(UsageRecord);
const decodeDeliveries = Schema.decodeUnknownOption(Schema.Array(Delivery));

export class ManagementError extends Schema.TaggedError<ManagementError>()("ManagementError", {
	reason: Schema.Literals(["unreachable", "unauthorized", "status", "mismatch"]),
	message: Schema.String,
	cause: Schema.Defect(),
	blockedBatch: Schema.optionalKey(
		Schema.Struct({
			queue: Schema.NullOr(QueueStatus),
			storageError: Schema.Boolean,
		}),
	),
}) {}

const BaseUrl = Config.String("GATEWAI_MANAGEMENT_URL").pipe(
	Config.withDefault("http://127.0.0.1:8317/v8/management"),
);

const RequestTimeout = Config.Duration("GATEWAI_MANAGEMENT_TIMEOUT").pipe(
	Config.withDefault(Duration.seconds(10)),
);

const ExternalQuotasDir = Config.String("GATEWAI_EXTERNAL_QUOTAS_DIR").pipe(Config.withDefault(""));

const KeySource = Config.Redacted("GATEWAI_MANAGEMENT_KEY").pipe(
	Config.map((key) => ({ kind: "inline" as const, key })),
	Config.orElse(() =>
		Config.String("GATEWAI_MANAGEMENT_KEY_FILE").pipe(
			Config.map((file) => ({ kind: "file" as const, file })),
		),
	),
);

const notConfigured = (message: string) => (cause: unknown) =>
	new ManagementError({ reason: "unauthorized", message, cause });

const ManagementKey = KeySource.pipe(
	Effect.mapError(notConfigured("management key is not configured")),
	Effect.flatMap((source) =>
		source.kind === "inline"
			? Effect.succeed(source.key)
			: Effect.try({
					try: () => Redacted.make(readFileSync(source.file, "utf8").trim()),
					catch: notConfigured("management key file could not be read"),
				}),
	),
);

const settings = Effect.all({
	baseUrl: BaseUrl.pipe(
		Effect.mapError(notConfigured("management url is not configured")),
		Effect.flatMap((value) => {
			const url = managementUrl(value);
			return url
				? Effect.succeed(url)
				: Effect.fail(
						new ManagementError({
							reason: "mismatch",
							message: "GATEWAI_MANAGEMENT_URL must end in /v8/management",
							cause: new TypeError("invalid management base URL"),
						}),
					);
		}),
	),
	key: ManagementKey,
	timeout: RequestTimeout.pipe(
		Effect.mapError(notConfigured("management timeout is not a duration")),
	),
});

const toManagementError = (
	error: HttpClientError.HttpClientError | Schema.SchemaError | Cause.TimeoutError,
) => {
	if (Schema.isSchemaError(error)) {
		return new ManagementError({
			reason: "mismatch",
			message: "response did not match the expected shape",
			cause: error,
		});
	}
	if (Cause.isTimeoutError(error)) {
		return new ManagementError({
			reason: "unreachable",
			message: "request timed out",
			cause: error,
		});
	}
	const reason = error.reason;
	if (reason._tag === "StatusCodeError") {
		const status = reason.response.status;
		return new ManagementError({
			reason: status === 401 || status === 403 ? "unauthorized" : "status",
			message: `${status} ${reason.request.method} ${reason.request.url}`,
			cause: error,
		});
	}
	if (reason._tag === "DecodeError" || reason._tag === "EmptyBodyError") {
		return new ManagementError({
			reason: "mismatch",
			message: "response body could not be decoded",
			cause: error,
		});
	}
	return new ManagementError({ reason: "unreachable", message: error.message, cause: error });
};

const decodeWith =
	<S extends Schema.Top>(schema: S) =>
	<E extends HttpClientError.HttpClientError | Cause.TimeoutError, R>(
		response: Effect.Effect<HttpClientResponse.HttpClientResponse, E, R>,
	) =>
		response.pipe(
			Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
			Effect.mapError(toManagementError),
		);

type UsageBatch =
	| { readonly kind: "legacy"; readonly records: ReadonlyArray<UsageRecord> }
	| {
			readonly kind: "durable";
			readonly records: ReadonlyArray<Delivery>;
			readonly storageError: boolean;
			readonly queue: QueueStatus | null;
			readonly acknowledge: Effect.Effect<void, ManagementError>;
	  };

export class ManagementApi extends Context.Service<
	ManagementApi,
	{
		readonly authFiles: Effect.Effect<AuthFiles, ManagementError>;
		readonly pools: Effect.Effect<Pools, ManagementError>;
		popUsage(count: number): Effect.Effect<UsageBatch, ManagementError>;
		readonly apiKeys: Effect.Effect<ReadonlyArray<string>, ManagementError>;
		readonly config: Effect.Effect<ProxyConfig, ManagementError>;
		readonly latestVersion: Effect.Effect<string, ManagementError>;
		resetQuota(authIndex: string): Effect.Effect<ResetQuotaResponse, ManagementError>;
		setPriority(name: string, priority: number): Effect.Effect<void, ManagementError>;
		readonly usageReads: Effect.Effect<ReadonlyArray<UsageRead>>;
	}
>()("gatewai-console/server/management/ManagementApi") {
	static readonly layerNoDeps = Layer.effect(
		ManagementApi,
		Effect.gen(function* () {
			const http = yield* HttpClient.HttpClient;
			const provider = yield* ConfigProvider.ConfigProvider;

			const clients = Effect.map(
				Effect.provideService(settings, ConfigProvider.ConfigProvider, provider),
				({ baseUrl, key, timeout }) => {
					const once = http.pipe(
						HttpClient.mapRequest(
							flow(
								HttpClientRequest.prependUrl(baseUrl),
								HttpClientRequest.bearerToken(key),
								HttpClientRequest.acceptJson,
							),
						),
						HttpClient.withScope,
						HttpClient.filterStatusOk,
						HttpClient.tap((response) => response.arrayBuffer),
						HttpClient.transformResponse((request) =>
							request.pipe(Effect.timeout(timeout), Effect.scoped),
						),
					);
					const retrying = once.pipe(
						HttpClient.retryTransient({ schedule: Schedule.exponential(200), times: 2 }),
					);
					return { once, retrying };
				},
			);
			type Clients = Effect.Success<typeof clients>;

			const read = <A>(use: (client: Clients["retrying"]) => Effect.Effect<A, ManagementError>) =>
				Effect.flatMap(clients, ({ retrying }) => use(retrying));
			const consume = <A>(use: (client: Clients["once"]) => Effect.Effect<A, ManagementError>) =>
				Effect.flatMap(clients, ({ once }) => use(once));

			const externalQuotasDir = yield* Effect.provideService(
				ExternalQuotasDir,
				ConfigProvider.ConfigProvider,
				provider,
			).pipe(Effect.catch(() => Effect.succeed("")));

			const authFiles = read((client) =>
				client.get("/credentials").pipe(decodeWith(AuthFiles)),
			).pipe(Effect.withSpan("ManagementApi.authFiles"));

			const popUsage = Effect.fn("ManagementApi.popUsage")((count: number) =>
				consume((client) =>
					client
						.get("/observability/usage/queue", {
							urlParams: { count: String(count) },
							headers: { "X-Gatewai-Delivery": "1" },
						})
						.pipe(
							decodeWith(UsageQueue),
							Effect.flatMap((records): Effect.Effect<UsageBatch, ManagementError> => {
								if ("records" in records) {
									const decoded = decodeDeliveries(records.records);
									const queue = records.queue ?? null;
									const ids =
										decoded._tag === "Some" ? decoded.value.map((record) => record.request_id) : [];
									if (
										queue?.blocked ||
										decoded._tag === "None" ||
										ids.length > count ||
										new Set(ids).size !== ids.length
									)
										return Effect.fail(
											new ManagementError({
												reason: "mismatch",
												message: "usage batch blocked: invalid records retained on gateway",
												cause: null,
												blockedBatch: { queue, storageError: records.storage_error },
											}),
										);
									return Effect.succeed({
										kind: "durable",
										records: decoded.value,
										queue,
										storageError: records.storage_error,
										acknowledge:
											ids.length === 0
												? Effect.void
												: HttpClientRequest.post("/observability/usage/queue/ack").pipe(
														HttpClientRequest.bodyJsonUnsafe(ids),
														client.execute,
														decodeWith(Schema.Struct({ acknowledged: Schema.Literal(true) })),
														Effect.asVoid,
													),
									});
								}
								const kept: Array<UsageRecord> = [];
								let dropped = 0;
								for (const record of records) {
									const result = decodeUsageRecord(record);
									if (result._tag === "Success") kept.push(result.success);
									else dropped += 1;
								}
								const batch: UsageBatch = { kind: "legacy", records: kept };
								return dropped === 0
									? Effect.succeed(batch)
									: Effect.logWarning("usage-queue: dropped records", dropped).pipe(
											Effect.as(batch),
										);
							}),
						),
				),
			);

			const resetQuota = Effect.fn("ManagementApi.resetQuota")((authIndex: string) =>
				consume((client) =>
					HttpClientRequest.post("/routing/cooldown/reset").pipe(
						HttpClientRequest.bodyJsonUnsafe({ auth_index: authIndex }),
						client.execute,
						decodeWith(ResetQuotaResponse),
					),
				),
			);

			const setPriority = Effect.fn("ManagementApi.setPriority")((name: string, priority: number) =>
				read((client) =>
					HttpClientRequest.patch("/credentials/fields").pipe(
						HttpClientRequest.bodyJsonUnsafe({ name, priority }),
						client.execute,
						decodeWith(PatchFieldsResponse),
						Effect.asVoid,
					),
				),
			);

			const liveReads: Array<{
				readonly reads: () => Array<UsageRead>;
				readonly prune: (current: ReadonlySet<string>) => void;
			}> = [];

			const liveRead = <A>(
				name: string,
				url: string,
				decode: (body: unknown) => Option.Option<A>,
				ttl?: number,
			) => {
				const live = new Map<string, LiveSlot<Observation<A>>>();
				const inflight = new Map<string, Effect.Effect<Observation<A> | undefined>>();
				const owners = new Map<string, string>();
				liveReads.push({
					reads: () =>
						[...live].flatMap(([key, slot]): Array<UsageRead> => {
							const authIndex = owners.get(key);
							if (authIndex === undefined) return [];
							return [
								{
									read: name,
									authIndex,
									outcome: slot.event,
									at: new Date(slot.at).toISOString(),
									nextAt: new Date(slot.until).toISOString(),
									strikes: slot.strikes,
								},
							];
						}),
					prune: (current) => {
						for (const [key, authIndex] of owners) {
							if (current.has(authIndex)) continue;
							owners.delete(key);
							live.delete(key);
							inflight.delete(key);
						}
					},
				});
				return (
					authIndex: string,
					header: Readonly<Record<string, string>>,
				): Effect.Effect<Observation<A> | undefined> => {
					const key = `${authIndex}:${header["Chatgpt-Account-Id"] ?? ""}`;
					owners.set(key, authIndex);
					return Effect.gen(function* () {
						const slot = live.get(key);
						if (isFresh(slot, Date.now())) return slot.value;

						let pending = inflight.get(key);
						if (!pending) {
							const task = read((client) =>
								HttpClientRequest.post("/requests/api-call").pipe(
									HttpClientRequest.bodyJsonUnsafe({
										auth_index: authIndex,
										method: "GET",
										url,
										header,
									}),
									client.execute,
									decodeWith(ApiCallResponse),
								),
							).pipe(
								Effect.tap((reply) =>
									reply.status_code === 429
										? Effect.logWarning(`${name} rate limited`)
										: Effect.void,
								),
								Effect.map((reply): Observation<A> | undefined => {
									const at = Date.now();
									const prev = live.get(key);
									if (reply.status_code === 429) {
										const next = remember(
											at,
											prev,
											"limited",
											prev?.value,
											retryAfterMs(headerValue(reply.header, "Retry-After"), at),
										);
										live.set(key, next);
										return next.value;
									}
									if (reply.status_code < 200 || reply.status_code >= 300) {
										live.set(key, remember(at, prev, "miss", undefined));
										return prev?.value;
									}
									const parsed = Option.flatMap(decodeJson(reply.body), decode);
									if (Option.isSome(parsed)) {
										const next = remember(
											at,
											prev,
											"ok",
											{ value: parsed.value, observedAt: new Date(at).toISOString() },
											undefined,
											ttl,
										);
										live.set(key, next);
										return next.value;
									}
									live.set(key, remember(at, prev, "miss", undefined));
									return prev?.value;
								}),
								Effect.catch((error) => {
									const prev = live.get(key);
									live.set(key, remember(Date.now(), prev, "miss", undefined));
									return Effect.logWarning(`${name} unavailable`, error.message).pipe(
										Effect.as(prev?.value),
									);
								}),
							);
							pending = yield* Effect.cachedWithTTL(task, Duration.zero);
							inflight.set(key, pending);
						}
						return yield* pending;
					}).pipe(Effect.withSpan(`ManagementApi.${name}`));
				};
			};

			const readXaiBilling = liveRead("xaiBilling", XAI_BILLING_URL, (body) =>
				Option.map(decodeXaiBilling(body), (billing) => billing.config),
			);
			const xaiBilling = (authIndex: string) => readXaiBilling(authIndex, XAI_HEADERS);

			const readCodexUsage = liveRead("codexUsage", CODEX_USAGE_URL, decodeCodexUsage);
			const codexUsage = (authIndex: string, accountId: string) =>
				readCodexUsage(authIndex, codexHeaders(accountId));

			const readClaudeUsage = liveRead(
				"claudeUsage",
				CLAUDE_USAGE_URL,
				decodeClaudeUsage,
				CLAUDE_USAGE_TTL_MS,
			);
			const claudeUsage = (authIndex: string) => readClaudeUsage(authIndex, CLAUDE_HEADERS);

			const readClaudeProfile = liveRead(
				"claudeProfile",
				CLAUDE_PROFILE_URL,
				decodeClaudeProfile,
				CLAUDE_PROFILE_TTL_MS,
			);
			const claudeProfile = (authIndex: string) => readClaudeProfile(authIndex, CLAUDE_HEADERS);

			const usageReads = Effect.sync(() => liveReads.flatMap((live) => live.reads()));

			const pools = Effect.gen(function* () {
				const files = yield* authFiles;
				const current = new Set(files.files.map((file) => file.auth_index));
				for (const live of liveReads) live.prune(current);
				const base = poolsOf(files);

				const xai = base.credentials.filter((credential) => credential.provider === "xai");
				const claudeOAuth = files.files.filter((file) => file.provider === "claude");
				const codex = files.files.flatMap((file) => {
					const accountId = file.id_token?.chatgpt_account_id;
					return file.provider === "codex" && accountId
						? [{ authIndex: file.auth_index, accountId }]
						: [];
				});
				const [billing, usage, anthropic, profiles] = yield* Effect.all(
					[
						Effect.forEach(
							xai,
							(credential) =>
								Effect.map(
									xaiBilling(credential.authIndex),
									(config) => [credential.authIndex, config] as const,
								),
							{ concurrency: 4 },
						),
						Effect.forEach(
							codex,
							({ authIndex, accountId }) =>
								Effect.map(codexUsage(authIndex, accountId), (read) => [authIndex, read] as const),
							{ concurrency: 4 },
						),
						Effect.forEach(
							claudeOAuth,
							({ auth_index: authIndex }) =>
								Effect.map(claudeUsage(authIndex), (read) => [authIndex, read] as const),
							{ concurrency: 4 },
						),
						Effect.forEach(
							claudeOAuth,
							({ auth_index: authIndex }) =>
								Effect.map(
									claudeProfile(authIndex),
									(profile) => [authIndex, profile?.value] as const,
								),
							{ concurrency: 4 },
						),
					],
					{ concurrency: "unbounded" },
				);
				const nowMs = Date.now();
				return withExternalCredentials(
					withRenewals(
						withClaudeUsage(
							withCodexUsage(withXaiBilling(base, new Map(billing)), new Map(usage)),
							new Map(anthropic),
						),
						new Map(profiles),
						nowMs,
					),
					readExternalCredentials(externalQuotasDir, nowMs),
				);
			}).pipe(Effect.withSpan("ManagementApi.pools"));

			return ManagementApi.of({
				authFiles,
				pools,
				popUsage,
				apiKeys: read((client) => client.get("/config/access/api-keys").pipe(decodeWith(ApiKeys))),
				config: read((client) => client.get("/config").pipe(decodeWith(ProxyConfig))),
				latestVersion: read((client) =>
					client.get("/server/latest-version").pipe(
						decodeWith(LatestVersion),
						Effect.map((body) => body["latest-version"]),
					),
				),
				resetQuota,
				setPriority,
				usageReads,
			});
		}),
	);

	static readonly layer = this.layerNoDeps.pipe(Layer.provide(FetchHttpClient.layer));
}
