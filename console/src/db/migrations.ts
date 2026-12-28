import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const migrations = {
	"0001_init": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`CREATE TABLE IF NOT EXISTS meta (key text PRIMARY KEY NOT NULL, value text NOT NULL)`;
	}),
	"0002_ledger": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`CREATE TABLE requests (
			request_id text PRIMARY KEY NOT NULL,
			timestamp text NOT NULL,
			client_hash text NOT NULL,
			provider text NOT NULL,
			model text NOT NULL,
			auth_index text,
			source text,
			stream integer NOT NULL DEFAULT 0,
			failed integer NOT NULL DEFAULT 0,
			latency_ms integer,
			ttft_ms integer,
			tokens_input integer NOT NULL DEFAULT 0,
			tokens_cached integer NOT NULL DEFAULT 0,
			tokens_cache_write integer NOT NULL DEFAULT 0,
			tokens_output integer NOT NULL DEFAULT 0,
			tokens_reasoning integer NOT NULL DEFAULT 0,
			reasoning_effort text,
			service_tier text,
			user_agent text,
			raw text NOT NULL,
			received_at text NOT NULL
		)`;
		yield* sql`CREATE INDEX requests_timestamp ON requests (timestamp)`;
		yield* sql`CREATE INDEX requests_client_timestamp ON requests (client_hash, timestamp)`;
		yield* sql`CREATE TABLE client_keys (
			hash text PRIMARY KEY NOT NULL,
			label text,
			first_seen text NOT NULL,
			last_seen text NOT NULL
		)`;
		yield* sql`CREATE TABLE credentials (
			name text PRIMARY KEY NOT NULL,
			provider text NOT NULL,
			label text NOT NULL,
			first_seen text NOT NULL,
			last_seen text NOT NULL
		)`;
		yield* sql`CREATE TABLE quota_snapshots (
			id integer PRIMARY KEY AUTOINCREMENT,
			credential text NOT NULL,
			observed_at text NOT NULL,
			recorded_at text NOT NULL,
			quota text NOT NULL
		)`;
		yield* sql`CREATE INDEX quota_snapshots_credential ON quota_snapshots (credential, recorded_at)`;
		yield* sql`CREATE TABLE request_rollups (
			hour text NOT NULL,
			client_hash text NOT NULL,
			provider text NOT NULL,
			model text NOT NULL,
			auth_index text NOT NULL,
			requests integer NOT NULL,
			failed integer NOT NULL,
			tokens_input integer NOT NULL,
			tokens_cached integer NOT NULL,
			tokens_cache_write integer NOT NULL,
			tokens_output integer NOT NULL,
			tokens_reasoning integer NOT NULL,
			latency_ms_sum integer NOT NULL,
			ttft_ms_sum integer NOT NULL,
			PRIMARY KEY (hour, client_hash, provider, model, auth_index)
		)`;
		yield* sql`CREATE TABLE collector_state (key text PRIMARY KEY NOT NULL, value text NOT NULL)`;
	}),
	"0003_credential_auth_index": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`ALTER TABLE credentials ADD COLUMN auth_index text`;
	}),
	"0004_alerts": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`CREATE TABLE alert_state (
			rule_id text NOT NULL,
			subject text NOT NULL,
			firing integer NOT NULL DEFAULT 0,
			since text,
			last_fired text,
			detail text,
			PRIMARY KEY (rule_id, subject)
		)`;
		yield* sql`CREATE TABLE alert_incidents (
			id integer PRIMARY KEY AUTOINCREMENT,
			rule_id text NOT NULL,
			subject text NOT NULL,
			what text NOT NULL,
			detail text,
			started_at text NOT NULL,
			ended_at text
		)`;
		yield* sql`CREATE INDEX alert_incidents_started ON alert_incidents (started_at)`;
	}),
	"0005_claude_reset_minute": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const minute = (value: string) => {
			const ms = Date.parse(value);
			return Number.isFinite(ms) ? new Date(Math.round(ms / 60_000) * 60_000).toISOString() : value;
		};
		const rows = yield* sql<{ id: number; credential: string; quota: string }>`
			SELECT id, credential, quota FROM quota_snapshots
			WHERE credential IN (SELECT name FROM credentials WHERE provider = 'claude')
			ORDER BY id`;
		const last = new Map<string, string>();
		const duplicates: Array<number> = [];
		for (const row of rows) {
			const quota = JSON.parse(row.quota) as { windows?: Array<{ resetsAt?: string | null }> };
			for (const window of quota.windows ?? []) {
				if (window.resetsAt) window.resetsAt = minute(window.resetsAt);
			}
			const normalised = JSON.stringify(quota);
			if (last.get(row.credential) === normalised) {
				duplicates.push(row.id);
				continue;
			}
			last.set(row.credential, normalised);
			if (normalised !== row.quota) {
				yield* sql`UPDATE quota_snapshots SET quota = ${normalised} WHERE id = ${row.id}`;
			}
		}
		for (let index = 0; index < duplicates.length; index += 500) {
			yield* sql`DELETE FROM quota_snapshots WHERE ${sql.in("id", duplicates.slice(index, index + 500))}`;
		}
	}),
	"0006_request_errors": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`ALTER TABLE requests ADD COLUMN error_status integer`;
		yield* sql`ALTER TABLE requests ADD COLUMN error_message text`;
	}),
	"0007_drop_stored_cookies": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const [bounds] = yield* sql<{ top: number | null }>`SELECT max(rowid) AS top FROM requests`;
		const top = bounds?.top ?? 0;
		for (let from = 0; from < top; from += 1_000) {
			yield* sql`UPDATE requests SET raw = json_remove(raw, '$.response_headers."Set-Cookie"')
				WHERE rowid > ${from} AND rowid <= ${from + 1_000} AND raw LIKE '%Set-Cookie%'`;
		}
	}),
	"0008_alert_identity": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`ALTER TABLE alert_state ADD COLUMN credential text`;
		yield* sql`ALTER TABLE alert_state ADD COLUMN pending_since text`;
		yield* sql`ALTER TABLE alert_state ADD COLUMN resets_at text`;
		yield* sql`ALTER TABLE alert_incidents ADD COLUMN credential text`;
	}),
	"0009_usage_receipts": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`CREATE TABLE usage_receipts (id text PRIMARY KEY NOT NULL) WITHOUT ROWID`;
	}),
	"0010_alert_reading": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`ALTER TABLE alert_state ADD COLUMN reading text`;
	}),
	"0011_backfill_alert_reading": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const rows = yield* sql<{ rule_id: string; subject: string; detail: string | null }>`
			SELECT rule_id, subject, detail FROM alert_state WHERE reading IS NULL`;
		const readingOf = (detail: string | null) => {
			if (
				!detail ||
				detail === "subject no longer reported" ||
				/awaiting (a fresh reading|sufficient fresh readings)/.test(detail)
			)
				return { _tag: "Pending" };
			const left = / remaining (\d+)% on /.exec(detail);
			if (left) return { _tag: "Remaining", percent: Number(left[1]) };
			const counts = /^(\d+) of (\d+) failed in /.exec(detail);
			if (counts)
				return { _tag: "Requests", requests: Number(counts[2]), failed: Number(counts[1]) };
			if (detail.endsWith(" not cooling")) return { _tag: "Cooling", cooling: false };
			if (detail.endsWith(" active")) return { _tag: "Health", active: true };
			return { _tag: "Text" };
		};
		for (const row of rows) {
			yield* sql`UPDATE alert_state SET reading = ${JSON.stringify(readingOf(row.detail))}
				WHERE rule_id = ${row.rule_id} AND subject = ${row.subject}`;
		}
	}),
};
