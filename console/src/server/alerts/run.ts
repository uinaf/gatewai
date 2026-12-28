import { Config, Effect, Option } from "effect";
import { SqlClient } from "effect/sql";

import type { QuotaAnalysis } from "#/domain/analysis";
import { POOLS_REFETCH_MS } from "#/domain/windows";
import { deliver } from "#/server/alerts/deliver";
import { compose, type Notice, sendTelegram } from "#/server/alerts/telegram";
import { evaluate, type FailureWindow, inScope, subjectsOf } from "#/server/alerts/evaluate";
import { AlertRules, type Rule } from "#/server/alerts/rules";
import {
	type AlertState,
	applyCondition,
	clearMissing,
	markCredentialsUnavailable,
	readStates,
	rekeySubjects,
} from "#/server/alerts/store";
import { quotaAnalysis } from "#/server/ledger/analysis";
import { credentialNames, failureWindows } from "#/server/ledger/queries";
import { readCollectorState } from "#/server/ledger/store";
import type { Pools } from "#/server/management/credential";

const ConsoleUrl = Config.String("GATEWAI_CONSOLE_URL").pipe(Config.option);

const reasonOf = (error: Effect.Error<ReturnType<typeof sendTelegram>>) =>
	error._tag === "HttpClientError"
		? error.response
			? `HTTP ${error.response.status}`
			: error.reason._tag
		: error._tag;

type Draft = Omit<Notice, "consoleUrl" | "now">;

const notices = (
	drafts: ReadonlyArray<Draft>,
	rules: ReadonlyMap<string, Rule>,
	before: ReadonlyArray<AlertState>,
	after: ReadonlyArray<AlertState>,
) => {
	const group = (rule: Rule | undefined, subject: string) =>
		rule && "window" in rule
			? JSON.stringify([subject, rule.window, rule.kind === "unused" ? "unused" : "low"])
			: null;
	const exhaustion = new Set<string | null>();
	for (const state of [...before, ...after]) {
		const rule = rules.get(state.rule_id);
		if (state.firing && rule?.kind === "exhaustion") exhaustion.add(group(rule, state.subject));
	}
	const active = (states: ReadonlyArray<AlertState>) =>
		new Set(
			states
				.filter((state) => state.firing)
				.map((state) => group(rules.get(state.rule_id), state.subject)),
		);
	const was = active(before);
	const now = active(after);
	const sent = new Set<string>();
	return drafts.filter((draft) => {
		if (draft.rule.kind === "reset-expiry") return draft.resolution === undefined;
		const key = group(draft.rule, draft.subject);
		if (!key || (draft.rule.kind === "remaining" && !exhaustion.has(key))) return true;
		if (sent.has(key) || was.has(key) === now.has(key)) return false;
		sent.add(key);
		return true;
	});
};

export const runAlerts = (pools: Pools | null, now: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const { rules, error } = yield* AlertRules;
		if (rules.length === 0) return { fired: 0, cleared: 0 };
		const subjects = subjectsOf(pools?.credentials ?? []);
		const completeInventory = pools && !pools.externalIncomplete;
		if (completeInventory) yield* rekeySubjects(subjects, now);
		else yield* markCredentialsUnavailable;
		const states = yield* readStates;
		const collector = yield* readCollectorState;
		let storageError: boolean | null = collector.storageError;
		if (!storageError && rules.some((rule) => rule.kind === "usage-storage")) {
			const lastPop = Date.parse(collector.lastPopAt ?? "");
			const age = Date.parse(now) - lastPop;
			const [failed] = yield* sql`SELECT 1 FROM collector_state WHERE key = 'error:pop'`;
			if (
				failed ||
				collector.blocked ||
				!(age >= -POOLS_REFETCH_MS && age <= 15 * 60_000) ||
				(collector.startedAt && lastPop < Date.parse(collector.startedAt))
			)
				storageError = null;
		}
		const firing = new Map(
			states.filter((s) => s.firing).map((s) => [`${s.rule_id}\u0000${s.subject}`, s.resets_at]),
		);
		const wasFiring = (ruleId: string, subject: string) => firing.has(`${ruleId}\u0000${subject}`);
		const ruleById = new Map(rules.map((r) => [r.id, r]));
		const applicable = pools
			? rules
			: rules.filter((r) => r.kind === "stalled" || r.kind === "usage-storage");
		const failures = new Map<number, ReadonlyMap<string, FailureWindow>>();
		for (const rule of applicable) {
			if (rule.kind !== "failures" || failures.has(rule.minutes)) continue;
			const from = new Date(Date.parse(now) - rule.minutes * 60_000).toISOString();
			failures.set(
				rule.minutes,
				yield* failureWindows({ from, to: new Date(Date.parse(now)).toISOString() }),
			);
		}
		const smart = applicable.filter((r) => r.kind === "exhaustion" || r.kind === "unused");
		const analysis = new Map<string, QuotaAnalysis>();
		for (const credential of pools?.credentials ?? []) {
			if (smart.some((rule) => inScope(rule, credential))) {
				analysis.set(credential.name, yield* quotaAnalysis(credential.name, now));
			}
		}
		const results = evaluate(
			applicable,
			{
				credentials: pools?.credentials ?? [],
				failures,
				analysis,
				previousReset: (id, subject) => firing.get(`${id}\u0000${subject}`) ?? null,
				lastPopAt: collector.lastPopAt,
				storageError,
				startedAt: collector.startedAt,
				now,
			},
			wasFiring,
		);
		const drafts: Array<Draft> = [];
		const seen = new Set<string>();
		const complete = new Map<string, boolean>();
		for (const { condition, firing } of results) {
			complete.set(
				condition.ruleId,
				condition.reading._tag !== "Pending" && complete.get(condition.ruleId) !== false,
			);
			seen.add(`${condition.ruleId}\u0000${condition.subject}`);
			const rule = ruleById.get(condition.ruleId);
			if (!rule) continue;
			const crossing = yield* applyCondition(condition, firing, now, rule.forMinutes);
			if (!crossing) continue;
			const credential = condition.credential;
			drafts.push({
				rule,
				subject: condition.subject,
				what: crossing.what,
				detail: condition.detail,
				account: credential ? { label: credential.label, provider: credential.provider } : null,
				credential: credential?.name ?? null,
				resolution:
					crossing.transition === "fired"
						? undefined
						: condition.reset ||
							  (crossing.resetsAt !== null && Date.parse(crossing.resetsAt) <= Date.parse(now))
							? "window reset"
							: "recovered",
				firedAt: crossing.firedAt,
				resetsAt: condition.resetsAt ?? null,
				reason: condition.reason ?? null,
			});
		}
		if (completeInventory) {
			if (error) {
				for (const state of states) {
					if (!ruleById.has(state.rule_id)) seen.add(`${state.rule_id}\u0000${state.subject}`);
				}
			}
			const removed = yield* clearMissing(seen, now);
			const known = new Map(
				(removed.length > 0 ? yield* credentialNames : []).map((c) => [c.name, c]),
			);
			for (const row of removed) {
				const rule = ruleById.get(row.rule_id);
				if (!rule) continue;
				if (!complete.has(rule.id)) complete.set(rule.id, true);
				const own = /^([a-z0-9-]+):(.+)$/.exec(row.subject);
				const name = row.credential ?? row.subject;
				const stored = own ? { provider: own[1] ?? "", label: own[2] ?? "" } : known.get(name);
				drafts.push({
					rule,
					subject: row.subject,
					what: row.what,
					detail: row.detail ?? row.what,
					account: stored ? { label: stored.label, provider: stored.provider } : null,
					credential: row.credential ?? (stored ? name : null),
					resolution: "removed",
					firedAt: row.firedAt,
					resetsAt: null,
					reason: null,
				});
			}
		}
		for (const rule of applicable) {
			if (!rule.heartbeat || (!complete.has(rule.id) && !pools?.externalIncomplete)) continue;
			const firingRows = yield* sql<{ detail: string | null }>`
				SELECT detail FROM alert_state WHERE rule_id = ${rule.id} AND firing = 1`;
			if (!firingRows.length && !complete.get(rule.id)) continue;
			if (
				!firingRows.length &&
				pools?.externalIncomplete &&
				rule.kind !== "stalled" &&
				rule.kind !== "usage-storage" &&
				!rule.scope?.startsWith("credential:")
			)
				continue;
			const detail =
				firingRows
					.map((row) => row.detail)
					.filter(Boolean)
					.join("\n") || rule.id;
			yield* deliver(rule.heartbeat, firingRows.length > 0, detail).pipe(
				Effect.catch((error) =>
					Effect.logWarning("alerts: heartbeat delivery failed", rule.id, reasonOf(error)),
				),
			);
		}
		const fired = drafts.filter((d) => !d.resolution).length;
		const cleared = drafts.length - fired;
		if (drafts.length > 0) {
			const firingNow = (yield* readStates).filter((s) => s.firing);
			const consoleUrl = Option.getOrNull(yield* ConsoleUrl);
			for (const draft of notices(drafts, ruleById, states, firingNow)) {
				const message = compose({
					...draft,
					consoleUrl,
					now,
				});
				yield* sendTelegram(message).pipe(
					Effect.catch((error) =>
						Effect.logWarning("alerts: telegram delivery failed", draft.rule.id, reasonOf(error)),
					),
				);
			}
		}
		return { fired, cleared };
	});
