import { Schema } from "effect";
import {
	HttpApi,
	HttpApiEndpoint,
	HttpApiError,
	HttpApiGroup,
	HttpApiMiddleware,
} from "effect/http-api";

import {
	ActionResult,
	AlertsView,
	LedgerQuery,
	FiringCount,
	LedgerView,
	PoolsView,
} from "#/domain/views";

export class SameOrigin extends HttpApiMiddleware.Service<SameOrigin>()("console/SameOrigin", {
	error: HttpApiError.Forbidden,
}) {}

export class NoStore extends HttpApiMiddleware.Service<NoStore>()("console/NoStore") {}

export class ViewsApi extends HttpApi.make("console").add(
	HttpApiGroup.make("views")
		.add(
			HttpApiEndpoint.get("pools", "/pools", { success: PoolsView }),
			HttpApiEndpoint.post("resetCooldown", "/pools/reset-cooldown", {
				payload: Schema.Struct({ authIndex: Schema.NonEmptyString }),
				success: ActionResult,
			}).middleware(SameOrigin),
			HttpApiEndpoint.get("ledger", "/ledger", {
				query: LedgerQuery.fields,
				success: LedgerView,
			}),
			HttpApiEndpoint.get("alerts", "/alerts", {
				query: { page: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)) },
				success: AlertsView,
			}),
			HttpApiEndpoint.get("firing", "/alerts/firing", { success: FiringCount }),
		)
		.middleware(NoStore)
		.prefix("/api/views"),
) {}
