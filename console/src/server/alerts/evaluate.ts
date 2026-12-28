import { stamp } from "#/domain/time";
import { QUOTA_STALE_MS } from "#/domain/windows";
import type { Rule } from "#/server/alerts/rules";
import type { QuotaAnalysis } from "#/domain/analysis";
import type { Reading } from "#/domain/views";
import { QUOTA_GAP_MS, sameQuotaWindow } from "#/server/ledger/queries";
import type { Credential } from "#/server/management/credential";

const CLEAR_MARGIN = 5;

export interface Condition {
	readonly ruleId: string;
	readonly subject: string;
	readonly what: string;
	readonly detail: string;
	readonly reading: Reading;
	readonly remaining: number | null;
	readonly credential: Credential | null;
	readonly resetsAt?: string | null;
	readonly reset?: boolean;
	readonly reason?: string | null;
}

export const subjectsOf = (credentials: ReadonlyArray<Credential>): ReadonlyMap<string, string> => {
	const key = (c: Credential) => `${c.provider}:${c.label}`;
	const counts = new Map<string, number>();
	for (const c of credentials) counts.set(key(c), (counts.get(key(c)) ?? 0) + 1);
	return new Map(credentials.map((c) => [c.name, counts.get(key(c)) === 1 ? key(c) : c.name]));
};

export interface FailureWindow {
	readonly requests: number;
	readonly failed: number;
	readonly status: number | null;
	readonly reason: string | null;
}

const DEFAULT_MIN_REQUESTS = 10;

type SmartRule = Extract<Rule, { kind: "exhaustion" | "unused" }>;

const fresh = (at: string | null, now: number, maxAge = QUOTA_GAP_MS) => {
	const age = now - Date.parse(at ?? "");
	return age >= 0 && age <= maxAge;
};

const smartCondition = (
	rule: SmartRule,
	credential: Credential,
	subject: string,
	observation: Observation,
	before: boolean,
) => {
	const now = Date.parse(observation.now);
	const analysis = observation.analysis?.get(credential.name);
	const window = credential.quota.windows.find((w) => w.label === rule.window);
	const what =
		rule.kind === "unused"
			? `${rule.window} quota unused`
			: window && window.usedPercent >= 100
				? `${rule.window} exhausted`
				: `${rule.window} exhaustion likely`;
	const result = (
		firing: boolean,
		detail: string,
		reset = false,
		reading: Reading = { _tag: "Text" },
	) => ({
		condition: {
			ruleId: rule.id,
			subject,
			credential,
			what,
			detail: `${detail} on ${credential.label}`,
			reading,
			remaining: null,
			reset,
			resetsAt: rule.kind === "exhaustion" ? (window?.resetsAt ?? null) : null,
		},
		firing,
	});
	const unknown = result(before, `${rule.window} awaiting sufficient fresh readings`, false, {
		_tag: "Pending",
	});
	const observed = credential.quota.observedAt;
	if (
		!window?.resetsAt ||
		!observed ||
		!fresh(observed, now) ||
		!(Date.parse(window.resetsAt) > now)
	)
		return unknown;
	if (rule.kind === "exhaustion") {
		const previous = observation.previousReset?.(rule.id, subject);
		if (
			before &&
			previous &&
			(Date.parse(previous) <= Date.parse(observed) ||
				!sameQuotaWindow(Date.parse(previous), Date.parse(window.resetsAt)))
		)
			return result(false, `${rule.window} reset, ${100 - window.usedPercent}% remaining`, true);
		if (window.usedPercent >= 100)
			return result(true, `${rule.window} exhausted, reset ${stamp(window.resetsAt)}`);
		const forecast = analysis?.forecasts.find((f) => f.label === rule.window);
		if (
			!forecast ||
			forecast.confidence !== "ok" ||
			!fresh(forecast.observedAt, now) ||
			!sameQuotaWindow(Date.parse(forecast.resetsAt), Date.parse(window.resetsAt))
		)
			return unknown;
		if (forecast.etaAt === null)
			return result(false, `${rule.window} expected to last until reset`);
		const eta = Date.parse(forecast.etaAt);
		if (!(eta > now)) return unknown;
		return result(
			eta < Date.parse(window.resetsAt) && eta - now <= rule.leadMinutes * 60_000,
			`${rule.window} projected exhaustion ${stamp(forecast.etaAt)}, reset ${stamp(window.resetsAt)}`,
		);
	}
	const recent = analysis?.cycles
		.filter((cycle) => cycle.label === rule.window && Date.parse(cycle.to) <= Date.parse(observed))
		.sort((a, b) => Date.parse(b.to) - Date.parse(a.to))
		.slice(0, rule.cycles);
	if (
		!recent ||
		recent.length < rule.cycles ||
		Date.parse(observed) - Date.parse(recent[0].to) >= 7 * 86_400_000 ||
		recent.some(
			(cycle, index) =>
				!cycle.complete ||
				(index > 0 && !sameQuotaWindow(Date.parse(cycle.to), Date.parse(recent[index - 1].from))),
		)
	)
		return unknown;
	const unused = recent.map((cycle) => 100 - cycle.usedPercent);
	return result(
		unused.every((percent) => percent >= rule.minUnusedPercent),
		`${rule.window} unused over ${rule.cycles} complete cycles ending ${stamp(recent[0].to)}: ${unused.map((percent) => `${percent}%`).join(", ")}`,
	);
};

export interface Observation {
	readonly storageError?: boolean | null;
	readonly analysis?: ReadonlyMap<string, QuotaAnalysis>;
	readonly previousReset?: (ruleId: string, subject: string) => string | null;
	readonly credentials: ReadonlyArray<Credential>;
	readonly failures?: ReadonlyMap<number, ReadonlyMap<string, FailureWindow>>;
	readonly lastPopAt: string | null;
	readonly startedAt: string | null;
	readonly now: string;
}

export const inScope = (rule: Rule, credential: Credential): boolean => {
	const scope = rule.scope ?? "all";
	if (scope === "all") return true;
	if (scope.startsWith("provider:")) return credential.provider === scope.slice(9);
	return credential.name === scope.slice(11);
};

export const evaluate = (
	rules: ReadonlyArray<Rule>,
	observation: Observation,
	wasFiring: (ruleId: string, subject: string) => boolean,
): ReadonlyArray<{ readonly condition: Condition; readonly firing: boolean }> => {
	const subjects = subjectsOf(observation.credentials);
	return rules.flatMap((rule) => {
		if (rule.kind === "usage-storage") {
			const pending = observation.storageError == null;
			return [
				{
					condition: {
						ruleId: rule.id,
						subject: "collector",
						what: "gateway usage storage failed",
						detail: pending
							? "awaiting a successful usage read"
							: observation.storageError
								? "The gateway reported a storage failure in the last 15 minutes."
								: "no storage failures",
						reading: { _tag: pending ? "Pending" : "Text" },
						remaining: null,
						credential: null,
					},
					firing: observation.storageError ?? wasFiring(rule.id, "collector"),
				},
			];
		}
		if (rule.kind === "stalled") {
			const anchor =
				[observation.lastPopAt, observation.startedAt]
					.filter((v): v is string => v !== null)
					.sort()
					.at(-1) ?? null;
			const age = anchor
				? (Date.parse(observation.now) - Date.parse(anchor)) / 60_000
				: Number.POSITIVE_INFINITY;
			return [
				{
					condition: {
						ruleId: rule.id,
						subject: "collector",
						what: "collector stalled",
						detail: observation.lastPopAt
							? `last pop ${stamp(observation.lastPopAt)}`
							: "never popped",
						reading: { _tag: "Text" },
						remaining: null,
						credential: null,
					},
					firing: age > rule.minutes,
				},
			];
		}
		return observation.credentials
			.filter((c) => inScope(rule, c))
			.flatMap((credential): Array<{ condition: Condition; firing: boolean }> => {
				const subject = subjects.get(credential.name) ?? credential.name;
				switch (rule.kind) {
					case "exhaustion":
					case "unused":
						return [
							smartCondition(rule, credential, subject, observation, wasFiring(rule.id, subject)),
						];
					case "remaining": {
						const window = credential.quota.windows.find((w) => w.label === rule.window);
						const observedAt = credential.quota.windowObservedAt?.get(rule.window);
						const before = wasFiring(rule.id, subject);
						const stale =
							window?.resetsAt != null &&
							!(Date.parse(window.resetsAt) > Date.parse(observation.now));
						if (
							!window ||
							stale ||
							!fresh(
								observedAt === undefined ? credential.quota.observedAt : observedAt,
								Date.parse(observation.now),
								QUOTA_STALE_MS,
							)
						) {
							const what = `${rule.window} ${stale ? "reset" : "unavailable"}`;
							return [
								{
									condition: {
										ruleId: rule.id,
										subject,
										credential,
										what,
										detail: `${what}, awaiting a fresh reading on ${credential.label}`,
										reading: { _tag: "Pending" },
										remaining: null,
										resetsAt: window?.resetsAt ?? null,
									},
									firing: before,
								},
							];
						}
						const remaining = 100 - window.usedPercent;
						const firing = before
							? remaining < rule.remainingBelow + CLEAR_MARGIN
							: remaining < rule.remainingBelow;
						return [
							{
								condition: {
									ruleId: rule.id,
									subject,
									credential,
									what: `${rule.window} ${remaining <= 0 ? "exhausted" : "low"}`,
									detail: `${rule.window} remaining ${remaining}% on ${credential.label}`,
									reading: { _tag: "Remaining", percent: remaining },
									remaining,
									resetsAt: window.resetsAt,
								},
								firing,
							},
						];
					}
					case "reset-expiry": {
						const pending =
							credential.provider === "claude" &&
							!fresh(
								credential.quota.bankedResetsObservedAt ?? null,
								Date.parse(observation.now),
								QUOTA_STALE_MS,
							);
						const expiresAt = credential.quota.bankedResets?.expiresAt ?? null;
						const left = Date.parse(expiresAt ?? "") - Date.parse(observation.now);
						return [
							{
								condition: {
									ruleId: rule.id,
									subject,
									credential,
									what: "banked reset expiring",
									detail: pending
										? `awaiting banked resets on ${credential.label}`
										: expiresAt
											? `banked reset expires ${stamp(expiresAt)} on ${credential.label}`
											: `no banked reset with an expiry on ${credential.label}`,
									reading: { _tag: pending ? "Pending" : "Text" },
									remaining: null,
									resetsAt: expiresAt,
								},
								firing: pending
									? wasFiring(rule.id, subject)
									: left > 0 && left <= rule.leadMinutes * 60_000,
							},
						];
					}
					case "cooldown": {
						const cooldown = credential.cooldowns[0];
						const cooling = credential.status === "cooling";
						return [
							{
								condition: {
									ruleId: rule.id,
									subject,
									credential,
									what: "cooldown",
									detail: cooldown
										? [
												credential.label,
												cooldown.model,
												cooldown.until ? `until ${stamp(cooldown.until)}` : null,
											]
												.filter(Boolean)
												.join(" · ")
										: `${credential.label} ${cooling ? "cooling" : "not cooling"}`,
									reading: { _tag: "Cooling", cooling },
									remaining: null,
								},
								firing: cooling,
							},
						];
					}
					case "failures": {
						const window = observation.failures?.get(rule.minutes)?.get(credential.authIndex);
						const requests = window?.requests ?? 0;
						const failed = window?.failed ?? 0;
						const rate = requests === 0 ? 0 : (failed / requests) * 100;
						const firing = wasFiring(rule.id, subject)
							? rate > Math.max(0, rule.rateAbove - CLEAR_MARGIN)
							: requests >= (rule.minRequests ?? DEFAULT_MIN_REQUESTS) && rate >= rule.rateAbove;
						const cause = window?.reason ? ` · ${window.status ?? "?"} ${window.reason}` : "";
						return [
							{
								condition: {
									ruleId: rule.id,
									subject,
									credential,
									what: "failure rate high",
									detail: `${failed} of ${requests} failed in ${rule.minutes}m on ${credential.label}${cause}`,
									reading: { _tag: "Requests", requests, failed },
									remaining: null,
									reason: window?.reason ? `${window.status ?? "?"} ${window.reason}` : null,
								},
								firing,
							},
						];
					}
					case "unhealthy":
						return [
							{
								condition: {
									ruleId: rule.id,
									subject,
									credential,
									what:
										credential.status === "disabled"
											? "disabled"
											: credential.status === "limited"
												? "rate limited"
												: "refresh failed",
									detail: `${credential.label} ${credential.status}${credential.statusMessage ? `: ${credential.statusMessage}` : ""}`,
									reading: { _tag: "Health", active: credential.status === "active" },
									remaining: null,
								},
								firing:
									credential.status === "disabled" ||
									credential.status === "error" ||
									credential.status === "limited",
							},
						];
					default:
						return [];
				}
			});
	});
};
