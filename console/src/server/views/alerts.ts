import { Effect } from "effect";

import { ALERTS_PAGE_SIZE, type AlertsView, type Reading, type RuleView } from "#/domain/views";
import { AlertRules, describe, scopeLabel, trigger } from "#/server/alerts/rules";
import { type AlertState, listIncidents, readStates } from "#/server/alerts/store";
import { credentialNames } from "#/server/ledger/queries";
import { readCollectorState } from "#/server/ledger/store";
import { HostLabel } from "#/server/views/pools";

const latest = (values: ReadonlyArray<string | null>): string | null =>
	values.reduce<string | null>((best, v) => (v && (!best || v > best) ? v : best), null);

const percentOf = (reading: Reading): number =>
	reading._tag === "Remaining" ? reading.percent : Number.POSITIVE_INFINITY;

export const alertsView = (page: number, operator: string | null) =>
	Effect.gen(function* () {
		const host = yield* HostLabel;
		const fetchedAt = new Date().toISOString();
		const { rules, error } = yield* AlertRules;
		const states = yield* readStates;
		const { rows, total } = yield* listIncidents(page, ALERTS_PAGE_SIZE);
		const collector = yield* readCollectorState;
		const credentials = yield* credentialNames;
		const labels = new Map(credentials.map((c) => [c.name, c.label]));
		const live = new Set(credentials.flatMap((c) => (c.archived ? [] : [c.name])));
		const fileOf = (row: { subject: string; credential: string | null }) =>
			row.credential ?? row.subject;
		const labelOf = (row: { subject: string; credential: string | null }) =>
			labels.get(fileOf(row)) ?? row.subject.replace(/\.json$/, "");
		const byRule = new Map<string, Array<AlertState>>();
		for (const s of states) byRule.set(s.rule_id, [...(byRule.get(s.rule_id) ?? []), s]);
		return {
			ok: true as const,
			host,
			operator,
			fetchedAt,
			observedAt: collector.lastSnapshotAt,
			rules: rules.map((rule): RuleView => {
				const own = byRule.get(rule.id) ?? [];
				const firing = own.filter((s) => s.firing);
				const lastFired = latest(own.map((s) => s.last_fired));
				const clear = own
					.flatMap((s) =>
						!s.firing && s.detail && (s.subject === "collector" || live.has(s.credential ?? ""))
							? [{ subject: s.subject, detail: s.detail, reading: s.reading }]
							: [],
					)
					.sort(
						(a, b) =>
							percentOf(a.reading) - percentOf(b.reading) || a.subject.localeCompare(b.subject),
					);
				return {
					id: rule.id,
					scope: scopeLabel(rule),
					condition: describe(rule),
					trigger: trigger(rule),
					delivers: rule.heartbeat !== undefined,
					firing: firing.map((s) => ({
						subject: s.subject,
						credential: fileOf(s),
						label: labelOf(s),
						detail:
							s.reading._tag === "Pending" && s.detail
								? `last known: ${s.detail}`
								: (s.detail ?? ""),
						reading: s.reading,
						since: s.since ?? fetchedAt,
					})),
					clear,
					clearSince:
						firing.length > 0 || lastFired === null ? null : latest(own.map((s) => s.since)),
					lastFired,
				};
			}),
			incidents: rows.map((incident) => ({
				...incident,
				label: labelOf(incident),
				retired: !error && !rules.some((rule) => rule.id === incident.rule_id),
			})),
			total,
			page,
			error: error ?? (rules.length === 0 ? "no rules loaded; set GATEWAI_ALERTS_FILE" : null),
		} satisfies AlertsView;
	});

export const firingCount = Effect.gen(function* () {
	const { rules, error } = yield* AlertRules;
	const ids = new Set(rules.map((rule) => rule.id));
	const states = yield* readStates;
	return states.filter((s) => s.firing && (error || ids.has(s.rule_id))).length;
});
