import { Config, Effect } from "effect";

import type { ActionResult, PoolsView } from "#/domain/views";
import { withBilling } from "#/server/billing";
import { quotaAnalysis } from "#/server/ledger/analysis";
import type { Credential } from "#/server/management/credential";
import { ManagementApi } from "#/server/management/api";

export const HostLabel = Config.String("GATEWAI_HOST_LABEL").pipe(Config.withDefault("local"));

const withForecast = (account: Credential, fetchedAt: string) =>
	quotaAnalysis(account.name, fetchedAt, "current").pipe(
		Effect.map(({ forecasts }) => ({
			...account,
			forecasts: forecasts.filter((forecast) =>
				account.quota.windows.some(
					(window) =>
						window.label === forecast.label &&
						Date.parse(window.resetsAt ?? "") === Date.parse(forecast.resetsAt) &&
						window.usedPercent < 100,
				),
			),
		})),
		Effect.catch(() =>
			Effect.logWarning("pools: forecast history unavailable").pipe(Effect.as(account)),
		),
	);

export const poolsView = (operator: string | null, includeAnalysis = true) =>
	Effect.gen(function* () {
		const host = yield* HostLabel;
		const fetchedAt = new Date().toISOString();
		const result = yield* Effect.flatMap(ManagementApi, (api) => api.pools).pipe(
			Effect.flatMap((pools) =>
				Effect.gen(function* () {
					if (!includeAnalysis) return { ok: true as const, pools };
					const credentials = yield* Effect.forEach(pools.credentials, (account) =>
						withForecast(account, fetchedAt),
					);
					return { ok: true as const, pools: { ...pools, ...(yield* withBilling(credentials)) } };
				}),
			),
			Effect.catchTag("ManagementError", (error) =>
				Effect.logWarning("pools: management api failed", error.message).pipe(
					Effect.as({ ok: false as const, reason: error.reason, message: error.message }),
				),
			),
		);
		return { host, operator, fetchedAt, result } satisfies PoolsView;
	});

export const resetCooldown = (authIndex: string) =>
	Effect.flatMap(ManagementApi, (api) => api.resetQuota(authIndex)).pipe(
		Effect.as<ActionResult>({ ok: true }),
		Effect.catchTag("ManagementError", (error) =>
			Effect.succeed<ActionResult>({ ok: false, reason: error.reason, message: error.message }),
		),
	);
