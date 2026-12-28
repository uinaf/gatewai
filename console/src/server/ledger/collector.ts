import { Cause, Config, Duration, Effect, Layer, Schedule } from "effect";
import { HttpClient } from "effect/http";
import { SqlClient } from "effect/sql";

import { runAlerts } from "#/server/alerts/run";

import { ClientRegistry } from "#/server/ledger/clients";
import {
	incrementRowsWritten,
	insertRequests,
	pruneRequests,
	recordQuotaSnapshot,
	rollupSince,
	storeDeliveries,
	toRow,
	upsertCredentials,
	writeCollectorState,
} from "#/server/ledger/store";
import { ManagementApi } from "#/server/management/api";
import type { Pools } from "#/server/management/credential";
import type { UsageRead } from "#/server/management/live-read";
import type { QueueStatus } from "#/server/management/schema";
import { PriorityPins, PriorityProviders, planPriorities } from "#/server/management/priority";

const POP_EVERY = Duration.seconds(5);
const SNAPSHOT_EVERY = Duration.seconds(30);
const MAINTAIN_EVERY = Duration.hours(1);
const BATCH = 500;

const now = () => new Date().toISOString();

const noteError = (stage: string, message: string) =>
	Effect.logWarning(`collector: ${stage} failed`, message).pipe(
		Effect.andThen(
			writeCollectorState({ [`error:${stage}`]: message, [`error_at:${stage}`]: now() }),
		),
		Effect.catch(() => Effect.void),
	);

const clearError = (stage: string) =>
	writeCollectorState({ [`error:${stage}`]: null, [`error_at:${stage}`]: null });

const recordQueue = (queue: QueueStatus | null, blocked: boolean, storageError: boolean) =>
	writeCollectorState({
		usage_queue: queue ? JSON.stringify(queue) : null,
		usage_blocked: blocked ? 1 : null,
		usage_storage_error: storageError ? 1 : null,
	});

const collectBatch = Effect.gen(function* () {
	const api = yield* ManagementApi;
	const registry = yield* ClientRegistry;
	const batch = yield* api
		.popUsage(BATCH)
		.pipe(
			Effect.tapError((error) =>
				error.blockedQueue === undefined
					? Effect.void
					: recordQueue(error.blockedQueue, true, true),
			),
		);
	const receivedAt = now();
	let written: number;
	if (batch.kind === "durable") {
		yield* recordQueue(batch.queue, false, batch.storageError);
		written = yield* storeDeliveries(batch.records, registry, receivedAt);
		yield* batch.acknowledge;
	} else {
		const rows = batch.records.map((record) => toRow(record, receivedAt));
		written = yield* insertRequests(rows, registry);
		yield* incrementRowsWritten(written);
		yield* recordQueue(null, false, false);
	}
	return {
		popped: batch.records.length,
		written,
		more:
			batch.kind === "durable" &&
			batch.records.length === BATCH &&
			(batch.queue?.depth ?? 0) > BATCH,
	};
});

export const popOnce = Effect.gen(function* () {
	let popped = 0;
	let written = 0;
	for (let i = 0; i < 4; i++) {
		const batch = yield* Effect.uninterruptible(collectBatch);
		popped += batch.popped;
		written += batch.written;
		if (!batch.more) break;
		yield* Effect.yieldNow;
	}
	yield* writeCollectorState({ last_pop_at: now(), last_pop_count: popped });
	yield* clearError("pop");
	return { popped, written };
});

const usageFailure = (reads: ReadonlyArray<UsageRead>): string | null => {
	const failing = new Map<string, { count: number; nextAt: string }>();
	for (const read of reads) {
		if (read.outcome === "ok") continue;
		const key = `${read.read} ${read.outcome}`;
		const seen = failing.get(key);
		failing.set(key, {
			count: (seen?.count ?? 0) + 1,
			nextAt: seen && seen.nextAt < read.nextAt ? seen.nextAt : read.nextAt,
		});
	}
	if (failing.size === 0) return null;
	return [...failing]
		.map(([key, { count, nextAt }]) => `${key} x${count}, next ${nextAt}`)
		.join("; ");
};

const recordUsageReads = Effect.gen(function* () {
	const api = yield* ManagementApi;
	const sql = yield* SqlClient.SqlClient;
	const reads = yield* api.usageReads;
	yield* writeCollectorState({ usage_reads: JSON.stringify(reads) });
	const failure = usageFailure(reads);
	if (failure === null) return yield* clearError("usage");
	const [current] = yield* sql<{ value: string }>`
		SELECT value FROM collector_state WHERE key = 'error:usage'`;
	if (current?.value !== failure) yield* noteError("usage", failure);
});

const prioritize = (pools: Pools, at: string) =>
	Effect.gen(function* () {
		const providers = yield* PriorityProviders;
		const pins = yield* PriorityPins;
		const api = yield* ManagementApi;
		for (const change of planPriorities(pools.credentials, providers, Date.parse(at), pins)) {
			yield* api.setPriority(change.name, change.to);
			yield* Effect.logInfo("priority", `${change.name} ${change.from} -> ${change.to}`);
		}
		yield* clearError("priority");
	}).pipe(Effect.catch((error) => noteError("priority", error.message)));

const checkAlerts = Effect.fnUntraced(
	function* (pools: Pools | null, at: string) {
		const alerts = yield* runAlerts(pools, at);
		if (alerts.fired > 0 || alerts.cleared > 0) {
			yield* Effect.logInfo("alerts", `fired ${alerts.fired}, cleared ${alerts.cleared}`);
		}
		yield* clearError("alerts");
	},
	(effect, pools) =>
		effect.pipe(
			Effect.catchCause((cause) =>
				Cause.hasInterrupts(cause)
					? Effect.interrupt
					: noteError(
							"alerts",
							pools === null ? "collector-only evaluation failed" : "evaluation failed",
						),
			),
		),
);

export const snapshotOnce = Effect.gen(function* () {
	const api = yield* ManagementApi;
	const pools = yield* api.pools.pipe(Effect.tapError(() => checkAlerts(null, now())));
	const recordedAt = now();
	yield* upsertCredentials(pools.credentials, recordedAt);
	let recorded = 0;
	for (const credential of pools.credentials) {
		if (yield* recordQuotaSnapshot(credential, recordedAt)) recorded += 1;
	}
	yield* writeCollectorState({ last_snapshot_at: recordedAt });
	yield* clearError("snapshot");
	yield* recordUsageReads;
	yield* checkAlerts(pools, recordedAt);
	yield* prioritize(pools, recordedAt);
	return recorded;
});

export const maintainOnce = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const at = now();
	const [newest] = yield* sql<{
		latest: string | null;
	}>`SELECT max(timestamp) AS latest FROM requests`;
	if (newest?.latest) {
		yield* rollupSince(new Date(Date.parse(newest.latest) - 48 * 3_600_000).toISOString());
	}
	const pruned = yield* pruneRequests(at);
	yield* writeCollectorState({ last_maintenance_at: at });
	yield* clearError("maintain");
	return pruned;
});

const loop = <A, E>(
	stage: string,
	every: Duration.Duration,
	once: Effect.Effect<A, E, ManagementApi | SqlClient.SqlClient | HttpClient.HttpClient>,
) =>
	once.pipe(
		Effect.catchCause((cause) => noteError(stage, String(cause).split("\n")[0] ?? "unknown")),
		Effect.repeat(Schedule.spaced(every)),
		Effect.onInterrupt(() => Effect.logInfo(`collector: ${stage} stopped`)),
		Effect.forkScoped,
	);

const Enabled = Config.Boolean("GATEWAI_COLLECT").pipe(Config.withDefault(true));

export const Collector = Layer.effectDiscard(
	Effect.gen(function* () {
		if (!(yield* Enabled)) {
			yield* Effect.logInfo("collector: disabled by GATEWAI_COLLECT");
			return;
		}
		yield* writeCollectorState({ started_at: now() });
		yield* loop("pop", POP_EVERY, popOnce);
		yield* loop("snapshot", SNAPSHOT_EVERY, snapshotOnce);
		yield* loop("maintain", MAINTAIN_EVERY, maintainOnce);
		yield* Effect.logInfo("collector: started");
	}),
);
