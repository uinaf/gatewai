import { Schema } from "effect";

export const QuotaAnalysis = Schema.Struct({
	weekly: Schema.optionalKey(
		Schema.Struct({
			left: Schema.Number,
			resetsAt: Schema.NullOr(Schema.String),
			observedAt: Schema.String,
			burned: Schema.NullOr(Schema.Number),
		}),
	),
	forecasts: Schema.Array(
		Schema.Struct({
			label: Schema.String,
			etaAt: Schema.NullOr(Schema.String),
			confidence: Schema.Literals(["low", "ok"]),
			observedAt: Schema.String,
			resetsAt: Schema.String,
		}),
	),
	cycles: Schema.Array(
		Schema.Struct({
			label: Schema.String,
			from: Schema.String,
			to: Schema.String,
			usedPercent: Schema.Number,
			complete: Schema.Boolean,
		}),
	),
});
export type QuotaAnalysis = typeof QuotaAnalysis.Type;
