import { readFileSync } from "node:fs";

import { Config, Effect, Option, Schema } from "effect";

const Scope = Schema.String.pipe(
	Schema.check(
		Schema.isPattern(/^(all|provider:[a-z0-9-]+|credential:.+)$/, {
			description: "all, provider:<name>, or credential:<file name>",
		}),
	),
);

const common = {
	id: Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/))),
	scope: Schema.optionalKey(Scope),
	heartbeat: Schema.optionalKey(Schema.String),
	forMinutes: Schema.optionalKey(Schema.Number.pipe(Schema.check(Schema.isGreaterThan(0)))),
};

const smart = {
	...common,
	enabled: Schema.optionalKey(Schema.Boolean),
	window: Schema.NonEmptyString,
};

export const Rule = Schema.Union([
	Schema.Struct({
		...smart,
		kind: Schema.Literal("exhaustion"),
		leadMinutes: Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0))),
	}),
	Schema.Struct({
		...smart,
		kind: Schema.Literal("unused"),
		minUnusedPercent: Schema.Number.pipe(
			Schema.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(100)),
		),
		cycles: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 2, maximum: 4 }))),
	}),
	Schema.Struct({
		...common,
		kind: Schema.Literal("remaining"),
		window: Schema.NonEmptyString,
		remainingBelow: Schema.Number.pipe(
			Schema.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
		),
	}),
	Schema.Struct({
		...common,
		kind: Schema.Literal("reset-expiry"),
		leadMinutes: Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0))),
	}),
	Schema.Struct({ ...common, kind: Schema.Literal("cooldown") }),
	Schema.Struct({ ...common, kind: Schema.Literal("unhealthy") }),
	Schema.Struct({ ...common, kind: Schema.Literal("usage-storage") }),
	Schema.Struct({
		...common,
		kind: Schema.Literal("failures"),
		minutes: Schema.Number.pipe(
			Schema.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(90 * 24 * 60)),
		),
		rateAbove: Schema.Number.pipe(
			Schema.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(100)),
		),
		minRequests: Schema.optionalKey(Schema.Number.pipe(Schema.check(Schema.isGreaterThan(0)))),
	}),
	Schema.Struct({
		...common,
		kind: Schema.Literal("stalled"),
		minutes: Schema.Number.pipe(Schema.check(Schema.isGreaterThan(0))),
	}),
]);
export type Rule = typeof Rule.Type;

const decodeFile = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Struct({ rules: Schema.Array(Schema.Unknown) })),
);
const decodeRule = Schema.decodeUnknownOption(Rule, { onExcessProperty: "error" });
const decodeId = Schema.decodeUnknownOption(Schema.Struct({ id: common.id }));

interface Configuration {
	readonly rules: ReadonlyArray<Rule>;
	readonly error: string | null;
}

const parseRules = (source: string): Configuration => {
	const parsed = decodeFile(source);
	if (Option.isNone(parsed))
		return {
			rules: [],
			error: "invalid GATEWAI_ALERTS_FILE: expected a JSON object with a rules array",
		};
	const entries = parsed.value.rules;
	const counts = new Map<string, number>();
	for (const entry of entries) {
		const id = decodeId(entry);
		if (Option.isSome(id)) counts.set(id.value.id, (counts.get(id.value.id) ?? 0) + 1);
	}
	const invalid: number[] = [];
	const rules: Rule[] = [];
	for (const [index, entry] of entries.entries()) {
		const decoded = decodeRule(entry);
		if (Option.isNone(decoded) || counts.get(decoded.value.id) !== 1) {
			invalid.push(index + 1);
			continue;
		}
		const rule = decoded.value;
		if ((rule.kind !== "exhaustion" && rule.kind !== "unused") || rule.enabled === true)
			rules.push(rule);
	}
	return {
		rules,
		error: invalid.length
			? `GATEWAI_ALERTS_FILE: check fields and duplicate IDs at rule positions ${invalid.join(", ")}`
			: null,
	};
};

export const describe = (rule: Rule): string =>
	rule.forMinutes === undefined ? condition(rule) : `${condition(rule)} for ${rule.forMinutes}m`;

const condition = (rule: Rule): string => {
	switch (rule.kind) {
		case "exhaustion":
			return `${rule.window} projected to run out before reset in the next ${rule.leadMinutes}m (confident forecast)`;
		case "unused":
			return `${rule.window} at least ${rule.minUnusedPercent}% unused in each of ${rule.cycles} consecutive complete cycles`;
		case "remaining":
			return `${rule.window} remaining below ${rule.remainingBelow}%`;
		case "reset-expiry":
			return `banked reset expires within ${rule.leadMinutes}m`;
		case "cooldown":
			return "credential entered cooldown";
		case "unhealthy":
			return "credential disabled, rate limited, or failed refresh";
		case "failures":
			return `failure rate at or above ${rule.rateAbove}% over ${rule.minutes}m`;
		case "stalled":
			return `no records for ${rule.minutes}m`;
		case "usage-storage":
			return "gateway usage storage failed in the last 15 minutes";
	}
};

const forSuffix = (rule: Rule) => (rule.forMinutes === undefined ? "" : ` for ${rule.forMinutes}m`);

export const trigger = (rule: Rule): string => {
	switch (rule.kind) {
		case "remaining":
			return `below ${rule.remainingBelow}%${forSuffix(rule)}`;
		case "failures":
			return `≥ ${rule.rateAbove}% over ${rule.minutes}m${forSuffix(rule)}`;
		case "unhealthy":
			return `unavailable${forSuffix(rule)}`;
		case "usage-storage":
			return "failed in the last 15m";
		default:
			return describe(rule);
	}
};

export const scopeLabel = (rule: Rule): string =>
	rule.kind === "stalled" || rule.kind === "usage-storage"
		? "collector"
		: rule.scope === undefined || rule.scope === "all"
			? "all credentials"
			: rule.scope;

export const AlertRules = Config.String("GATEWAI_ALERTS_FILE").pipe(
	Config.withDefault(""),
	Effect.flatMap((file) =>
		file === ""
			? Effect.succeed<Configuration>({ rules: [], error: null })
			: Effect.try(() => readFileSync(file, "utf8")).pipe(Effect.map(parseRules)),
	),
	Effect.catch(() =>
		Effect.succeed<Configuration>({ rules: [], error: "cannot read GATEWAI_ALERTS_FILE" }),
	),
	Effect.tap(({ error }) => (error ? Effect.logWarning("alerts", error) : Effect.void)),
);
