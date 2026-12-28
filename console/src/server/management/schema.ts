import { Schema } from "effect";

const Signals = Schema.Record(Schema.String, Schema.String);

const QuotaSnapshot = Schema.Struct({
	observed_at: Schema.optionalKey(Schema.String),
	signals: Schema.optionalKey(Signals),
});

const Cooldown = Schema.Struct({
	scope: Schema.optionalKey(Schema.String),
	model_key: Schema.optionalKey(Schema.String),
	reason: Schema.optionalKey(Schema.String),
	retry_at: Schema.optionalKey(Schema.String),
	remaining_seconds: Schema.optionalKey(Schema.Number),
	http_status: Schema.optionalKey(Schema.Number),
});

const RequestBucket = Schema.Struct({
	time: Schema.String,
	success: Schema.Number,
	failed: Schema.Number,
});

export const AuthFile = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	auth_index: Schema.String,
	provider: Schema.String,
	label: Schema.optionalKey(Schema.String),
	email: Schema.optionalKey(Schema.String),
	account_type: Schema.optionalKey(Schema.String),
	status: Schema.String,
	status_message: Schema.optionalKey(Schema.String),
	disabled: Schema.Boolean,
	unavailable: Schema.optionalKey(Schema.Boolean),
	cooldowns: Schema.optionalKey(Schema.NullOr(Schema.Array(Cooldown))),
	success: Schema.optionalKey(Schema.Number),
	failed: Schema.optionalKey(Schema.Number),
	last_refresh: Schema.optionalKey(Schema.String),
	recent_requests: Schema.optionalKey(Schema.NullOr(Schema.Array(RequestBucket))),
	quota: Schema.optionalKey(QuotaSnapshot),
	model_quotas: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, QuotaSnapshot))),
	websockets: Schema.optionalKey(Schema.Boolean),
	priority: Schema.optionalKey(Schema.NullOr(Schema.Number)),
	id_token: Schema.optionalKey(
		Schema.NullOr(
			Schema.Struct({
				chatgpt_account_id: Schema.optionalKey(Schema.String),
				plan_type: Schema.optionalKey(Schema.String),
				chatgpt_subscription_active_until: Schema.optionalKey(Schema.String),
			}),
		),
	),
});
export type AuthFile = typeof AuthFile.Type;

export const AuthFiles = Schema.Struct({
	observed_at: Schema.optionalKey(Schema.String),
	files: Schema.Array(AuthFile),
});
export type AuthFiles = typeof AuthFiles.Type;

const Tokens = Schema.optionalKey(Schema.Natural);

const TokenBreakdown = Schema.Struct({
	total_tokens: Tokens,
	input: Schema.optionalKey(
		Schema.Struct({
			total_tokens: Tokens,
			uncached_tokens: Tokens,
			cache_read_tokens: Tokens,
			cache_write_tokens: Tokens,
		}),
	),
	output: Schema.optionalKey(
		Schema.Struct({
			total_tokens: Tokens,
			reasoning_tokens: Tokens,
		}),
	),
});

export const UsageRecord = Schema.Struct({
	request_id: Schema.optionalKey(Schema.String),
	timestamp: Schema.String,
	api_key: Schema.optionalKey(Schema.String),
	auth_index: Schema.optionalKey(Schema.String),
	source: Schema.optionalKey(Schema.String),
	provider: Schema.String,
	model: Schema.String,
	alias: Schema.optionalKey(Schema.String),
	stream: Schema.optionalKey(Schema.Boolean),
	failed: Schema.optionalKey(Schema.Boolean),
	fail: Schema.optionalKey(
		Schema.Struct({
			status_code: Schema.optionalKey(Schema.Number),
			body: Schema.optionalKey(Schema.String),
		}),
	),
	token_breakdown: Schema.optionalKey(TokenBreakdown),
	reasoning_effort: Schema.optionalKey(Schema.String),
	service_tier: Schema.optionalKey(Schema.String),
	user_agent: Schema.optionalKey(Schema.String),
	client_ip: Schema.optionalKey(Schema.String),
	response_headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(Schema.String))),
});
export type UsageRecord = typeof UsageRecord.Type;

const Timestamp = Schema.String.check(
	Schema.makeFilter((value) => Number.isFinite(Date.parse(value))),
);
export const Delivery = Schema.Struct({
	...UsageRecord.fields,
	timestamp: Timestamp,
	request_id: Schema.String.check(Schema.isUUID()),
	client_hash: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
});
export type Delivery = typeof Delivery.Type;
export const QueueStatus = Schema.Struct({
	depth: Schema.Natural,
	oldest_at: Schema.NullOr(Timestamp),
	lost: Schema.Natural,
	blocked: Schema.Boolean,
});
export type QueueStatus = typeof QueueStatus.Type;
const PendingUsage = Schema.Struct({
	records: Schema.Array(Schema.Unknown),
	storage_error: Schema.Boolean,
	queue: Schema.optionalKey(QueueStatus),
});
export const UsageQueue = Schema.Union([PendingUsage, Schema.Array(Schema.Unknown)]);

export const ApiKeys = Schema.Array(Schema.String);

export const LatestVersion = Schema.Struct({ "latest-version": Schema.String });

export const ProxyConfig = Schema.Struct({
	server: Schema.optionalKey(
		Schema.Struct({ "commercial-mode": Schema.optionalKey(Schema.Boolean) }),
	),
	observability: Schema.optionalKey(
		Schema.Struct({
			logs: Schema.optionalKey(
				Schema.Struct({ "request-log": Schema.optionalKey(Schema.Boolean) }),
			),
		}),
	),
	access: Schema.optionalKey(Schema.Struct({ "api-keys": Schema.optionalKey(ApiKeys) })),
});
export type ProxyConfig = typeof ProxyConfig.Type;

export const ResetQuotaResponse = Schema.Struct({
	status: Schema.String,
	auth_index: Schema.optionalKey(Schema.String),
	models: Schema.optionalKey(Schema.Unknown),
});
export type ResetQuotaResponse = typeof ResetQuotaResponse.Type;

export const PatchFieldsResponse = Schema.Struct({ status: Schema.String });
