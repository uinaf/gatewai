import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

import { Reading } from "#/domain/views";
import type { Condition } from "#/server/alerts/evaluate";

const AlertState = Schema.Struct({
	rule_id: Schema.String,
	subject: Schema.String,
	firing: Schema.BooleanFromBit,
	since: Schema.NullOr(Schema.String),
	last_fired: Schema.NullOr(Schema.String),
	detail: Schema.NullOr(Schema.String),
	credential: Schema.NullOr(Schema.String),
	pending_since: Schema.NullOr(Schema.String),
	resets_at: Schema.NullOr(Schema.String),
	reading: Schema.fromJsonString(Reading),
});
export type AlertState = typeof AlertState.Type;

const decodeStates = Schema.decodeUnknownEffect(Schema.Array(AlertState));
const encodeReading = Schema.encodeSync(Schema.fromJsonString(Reading));
const PENDING = encodeReading({ _tag: "Pending" });

export const markCredentialsUnavailable = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	yield* sql`UPDATE alert_state SET reading = ${PENDING}
		WHERE credential IS NOT NULL AND reading <> ${PENDING}`;
});

export const readStates = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	return yield* decodeStates(yield* sql`SELECT * FROM alert_state ORDER BY rule_id, subject`);
});

interface Crossing {
	readonly transition: "fired" | "cleared";
	readonly what: string;
	readonly firedAt: string | null;
	readonly resetsAt: string | null;
}

export const applyCondition = (
	condition: Condition,
	firing: boolean,
	now: string,
	forMinutes?: number,
) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		return yield* sql.withTransaction(
			applyConditionUnsafe(sql, condition, firing, now, forMinutes ?? 0),
		);
	});

const applyConditionUnsafe = (
	sql: SqlClient.SqlClient,
	condition: Condition,
	firing: boolean,
	now: string,
	forMinutes: number,
) =>
	Effect.gen(function* () {
		const key = { rule_id: condition.ruleId, subject: condition.subject };
		const credential = condition.credential?.name ?? null;
		const reading = encodeReading(condition.reading);
		const [current] = yield* decodeStates(
			yield* sql`SELECT * FROM alert_state
				WHERE rule_id = ${key.rule_id} AND subject = ${key.subject}`,
		);
		const was = current?.firing ?? false;
		const pendingSince = current?.pending_since ?? now;
		const confirmed = Date.parse(now) - Date.parse(pendingSince) >= forMinutes * 60_000;
		if (firing && !was && confirmed) {
			const resetsAt = condition.resetsAt ?? null;
			yield* sql`INSERT INTO alert_state ${sql.insert({
				...key,
				firing: 1,
				since: now,
				last_fired: now,
				detail: condition.detail,
				reading,
				credential,
				pending_since: null,
				resets_at: resetsAt,
			})} ON CONFLICT (rule_id, subject) DO UPDATE SET
				firing = 1, since = excluded.since, last_fired = excluded.last_fired,
				detail = excluded.detail, reading = excluded.reading, credential = excluded.credential,
				pending_since = NULL, resets_at = excluded.resets_at`;
			yield* sql`INSERT INTO alert_incidents ${sql.insert({
				...key,
				what: condition.what,
				detail: condition.detail,
				started_at: now,
				ended_at: null,
				credential,
			})}`;
			const fired: Crossing = { transition: "fired", what: condition.what, firedAt: now, resetsAt };
			return fired;
		}
		if (!firing && was) {
			const [open] = yield* sql<{ what: string }>`SELECT what FROM alert_incidents
				WHERE rule_id = ${key.rule_id} AND subject = ${key.subject} AND ended_at IS NULL
				ORDER BY id DESC LIMIT 1`;
			yield* sql`UPDATE alert_state SET firing = 0, since = ${now}, detail = ${condition.detail},
				reading = ${reading}, pending_since = NULL
				WHERE rule_id = ${key.rule_id} AND subject = ${key.subject}`;
			yield* sql`UPDATE alert_incidents SET ended_at = ${now}
				WHERE rule_id = ${key.rule_id} AND subject = ${key.subject} AND ended_at IS NULL`;
			const cleared: Crossing = {
				transition: "cleared",
				what: open?.what ?? condition.what,
				firedAt: current?.since ?? null,
				resetsAt: current?.resets_at ?? null,
			};
			return cleared;
		}
		const pending = firing && !was ? pendingSince : null;
		if (!current) {
			yield* sql`INSERT INTO alert_state ${sql.insert({
				...key,
				firing: 0,
				since: now,
				last_fired: null,
				detail: condition.detail,
				reading,
				credential,
				pending_since: pending,
				resets_at: null,
			})}`;
		} else {
			const detail =
				was && condition.reading._tag === "Pending" ? current.detail : condition.detail;
			yield* sql`UPDATE alert_state SET detail = ${detail}, reading = ${reading},
				credential = ${credential}, pending_since = ${pending}
				WHERE rule_id = ${key.rule_id} AND subject = ${key.subject}`;
		}
		return null;
	});

export const rekeySubjects = (subjects: ReadonlyMap<string, string>, now: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		for (const [name, subject] of subjects) {
			if (name === subject) continue;
			yield* sql.withTransaction(
				Effect.gen(function* () {
					yield* sql`DELETE FROM alert_state WHERE subject = ${subject} AND firing = 0
						AND rule_id IN (SELECT rule_id FROM alert_state WHERE subject = ${name} AND firing = 1)`;
					yield* sql`UPDATE OR IGNORE alert_state SET subject = ${subject}, credential = ${name}
						WHERE subject = ${name}`;
					yield* sql`DELETE FROM alert_state WHERE subject = ${name}`;
					yield* sql`UPDATE alert_incidents SET ended_at = ${now}
						WHERE subject = ${name} AND ended_at IS NULL AND EXISTS (
							SELECT 1 FROM alert_incidents AS kept WHERE kept.rule_id = alert_incidents.rule_id
								AND kept.subject = ${subject} AND kept.ended_at IS NULL)`;
					yield* sql`UPDATE alert_incidents SET subject = ${subject}, credential = ${name}
						WHERE subject = ${name} AND ended_at IS NULL`;
				}),
			);
		}
	});

interface Removed {
	readonly rule_id: string;
	readonly subject: string;
	readonly credential: string | null;
	readonly detail: string | null;
	readonly what: string;
	readonly firedAt: string | null;
}

export const clearMissing = (seen: ReadonlySet<string>, now: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const rows = yield* decodeStates(
			yield* sql`SELECT * FROM alert_state WHERE firing = 1 OR pending_since IS NOT NULL`,
		);
		const removed: Array<Removed> = [];
		for (const row of rows) {
			if (seen.has(`${row.rule_id}\u0000${row.subject}`)) continue;
			if (!row.firing) {
				yield* sql`UPDATE alert_state SET pending_since = NULL
					WHERE rule_id = ${row.rule_id} AND subject = ${row.subject}`;
				continue;
			}
			const open = yield* sql.withTransaction(
				Effect.gen(function* () {
					const [incident] = yield* sql<{ what: string }>`SELECT what FROM alert_incidents
						WHERE rule_id = ${row.rule_id} AND subject = ${row.subject} AND ended_at IS NULL
						ORDER BY id DESC LIMIT 1`;
					yield* sql`UPDATE alert_state SET firing = 0, since = ${now}, detail = 'subject no longer reported',
						reading = ${PENDING}
						WHERE rule_id = ${row.rule_id} AND subject = ${row.subject}`;
					yield* sql`UPDATE alert_incidents SET ended_at = ${now}
						WHERE rule_id = ${row.rule_id} AND subject = ${row.subject} AND ended_at IS NULL`;
					return incident;
				}),
			);
			removed.push({
				rule_id: row.rule_id,
				subject: row.subject,
				credential: row.credential,
				detail: row.detail,
				what: open?.what ?? row.rule_id,
				firedAt: row.since,
			});
		}
		return removed;
	});

const Incident = Schema.Struct({
	id: Schema.Number,
	rule_id: Schema.String,
	subject: Schema.String,
	what: Schema.String,
	detail: Schema.NullOr(Schema.String),
	started_at: Schema.String,
	ended_at: Schema.NullOr(Schema.String),
	credential: Schema.NullOr(Schema.String),
});

const decodeIncidents = Schema.decodeUnknownEffect(Schema.Array(Incident));

export const listIncidents = (page: number, size: number) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const [count] = yield* sql<{ n: number }>`SELECT count(*) AS n FROM alert_incidents`;
		const rows = yield* decodeIncidents(
			yield* sql`SELECT * FROM alert_incidents
				ORDER BY started_at DESC LIMIT ${size} OFFSET ${(page - 1) * size}`,
		);
		return { rows, total: count?.n ?? 0 };
	});
