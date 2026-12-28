import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { Schema } from "effect";

import { POOLS_REFETCH_MS } from "#/domain/windows";
import type { Credential, Pools } from "#/server/management/credential";
import type { QuotaWindow } from "#/server/management/quota";

export const EXTERNAL_QUOTAS_STALE_MS = 15 * 60 * 1000;

const ExternalWindow = Schema.Struct({
	label: Schema.String,
	usedPercent: Schema.Number,
	resetsAt: Schema.NullOr(Schema.String),
	status: Schema.Literals(["allowed", "limited", "rejected", "unknown"]),
});

const ExternalCredential = Schema.Struct({
	provider: Schema.String,
	name: Schema.String,
	authIndex: Schema.String,
	label: Schema.String,
	status: Schema.Literals(["active", "cooling", "disabled", "limited", "error"]),
	statusMessage: Schema.NullOr(Schema.String),
	windows: Schema.Array(ExternalWindow),
});

const ExternalQuotaSnapshot = Schema.Struct({
	observedAt: Schema.String,
	credentials: Schema.Array(ExternalCredential),
});

const decodeSnapshot = Schema.decodeUnknownOption(ExternalQuotaSnapshot);

const clampPercent = (value: number): number =>
	Number.isFinite(value) ? Math.min(100, Math.max(0, Math.round(value))) : 0;

const toWindow = (window: typeof ExternalWindow.Type): QuotaWindow => ({
	label: window.label,
	usedPercent: clampPercent(window.usedPercent),
	resetsAt: window.resetsAt,
	status: window.status,
});

interface ExternalRead {
	readonly credentials: ReadonlyArray<Credential>;
	readonly complete: boolean;
}

export const readExternalCredentials = (dir: string, now: number): ExternalRead => {
	const trimmed = dir.trim();
	if (trimmed === "") return { credentials: [], complete: true };
	let entries: Array<string>;
	try {
		entries = readdirSync(trimmed)
			.filter((entry) => entry.endsWith(".json") && !entry.startsWith("."))
			.sort();
	} catch {
		return { credentials: [], complete: false };
	}
	let complete = true;
	const credentials: Array<Credential> = [];
	for (const entry of entries) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(readFileSync(join(trimmed, entry), "utf8"));
		} catch {
			complete = false;
			continue;
		}
		const decoded = decodeSnapshot(parsed);
		if (decoded._tag === "None") {
			complete = false;
			continue;
		}
		const snapshot = decoded.value;
		const observedMs = Date.parse(snapshot.observedAt);
		const age = now - observedMs;
		const stale = !(age >= -POOLS_REFETCH_MS && age <= EXTERNAL_QUOTAS_STALE_MS);
		if (stale) complete = false;
		for (const item of snapshot.credentials) {
			const windows = stale ? [] : item.windows.map(toWindow);
			credentials.push({
				name: item.name,
				authIndex: item.authIndex,
				provider: item.provider,
				label: item.label,
				plan: null,
				status: stale ? "error" : item.status,
				statusMessage: stale ? "external quota snapshot is stale." : item.statusMessage,
				cooldowns: [],
				success: 0,
				failed: 0,
				lastRefresh: snapshot.observedAt,
				recentRequests: [],
				websockets: null,
				priority: 0,
				renewsAt: null,
				quota: {
					observedAt: snapshot.observedAt,
					windows,
					credits: null,
					onDemand: null,
					bankedResets: null,
					plan: null,
					overage: null,
				},
			});
		}
	}
	return { credentials, complete };
};

export const withExternalCredentials = (pools: Pools, external: ExternalRead): Pools => {
	const seen = new Set(pools.credentials.map((credential) => credential.authIndex));
	const added = external.credentials.filter((credential) => {
		if (seen.has(credential.authIndex)) return false;
		seen.add(credential.authIndex);
		return true;
	});
	const merged =
		added.length === 0 ? pools : { ...pools, credentials: [...pools.credentials, ...added] };
	return external.complete ? merged : { ...merged, externalIncomplete: true };
};
