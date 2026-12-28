import { Clock, Effect, Result } from "effect";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { isIPv4 } from "node:net";

import { type BreakdownRow, breakdown } from "#/server/ledger/queries";
import { ManagementApi } from "#/server/management/api";
import type { Pools } from "#/server/management/credential";

const accountId = (id: string) =>
	/^[0-9a-f]{16}$/.test(id) ? id : createHash("sha256").update(id).digest("hex").slice(0, 16);

const displayName = (label: string) => label.replace(/\.json$/, "") || "unnamed";

const descriptions = {
	pools_available: "Whether the console could read the gateway pools.",
	requests_total: "Requests recorded by the gateway.",
	errors_total: "Failed requests recorded by the gateway.",
	quota_remaining_ratio: "Fraction of quota remaining in the window.",
	quota_reset_timestamp_seconds: "Unix timestamp of the next quota reset.",
	on_demand_spend_usd: "Reported on-demand spend in US dollars.",
	requests_24h: "Requests in the last 24 hours.",
	errors_24h: "Failed requests in the last 24 hours.",
	tokens_24h: "Tokens consumed in the last 24 hours.",
};

export const exposition = (pools: Pools | null, rows: ReadonlyArray<BreakdownRow>) => {
	const families = new Map<keyof typeof descriptions, string[]>();
	const sample = (
		name: keyof typeof descriptions,
		labels: Record<string, string>,
		value: number | null,
	) => {
		if (value === null || !Number.isFinite(value)) return;
		const tags = Object.entries(labels)
			.map(([key, label]) => {
				const escaped = label
					.replaceAll("\\", "\\\\")
					.replaceAll("\n", "\\n")
					.replaceAll('"', '\\"');
				return `${key}="${escaped}"`;
			})
			.join(",");
		let lines = families.get(name);
		if (!lines) {
			lines = [
				`# HELP gatewai_${name} ${descriptions[name]}`,
				`# TYPE gatewai_${name} ${name.endsWith("_total") ? "counter" : "gauge"}`,
			];
			families.set(name, lines);
		}
		lines.push(`gatewai_${name}{${tags}} ${value}`);
	};
	const credentials = new Map(pools?.credentials.map((c) => [c.authIndex, c]));
	sample("pools_available", {}, Number(pools !== null));
	for (const [key, c] of credentials) {
		const labels = { provider: c.provider, account: accountId(key), name: displayName(c.label) };
		sample("requests_total", labels, c.success + c.failed);
		sample("errors_total", labels, c.failed);
		for (const window of c.quota.windows) {
			const tags = { ...labels, window: window.label };
			sample("quota_remaining_ratio", tags, (100 - window.usedPercent) / 100);
			if (window.resetsAt)
				sample("quota_reset_timestamp_seconds", tags, Date.parse(window.resetsAt) / 1000);
		}
		if (c.quota.onDemand) sample("on_demand_spend_usd", labels, c.quota.onDemand.usedCents / 100);
	}
	const byKey = new Map(rows.map((r) => [r.key, r]));
	for (const key of new Set([...credentials.keys(), ...byKey.keys()])) {
		const row = byKey.get(key);
		const providers = new Set(row?.share.map((model) => model.provider));
		const provider =
			credentials.get(key)?.provider ??
			(providers.size === 1 ? row?.share[0]?.provider : null) ??
			"unknown";
		const credential = credentials.get(key);
		const labels = {
			provider,
			account: key ? accountId(key) : "unknown",
			name: credential ? displayName(credential.label) : "unknown",
		};
		sample("requests_24h", labels, row?.requests ?? 0);
		sample("errors_24h", labels, row ? Math.round(row.errorRate * row.requests) : 0);
		sample("tokens_24h", labels, row?.tokens ?? 0);
	}
	return [...families.values()].flat().join("\n") + "\n";
};

export const collectMetrics = Effect.gen(function* () {
	const now = yield* Clock.currentTimeMillis;
	const range = { from: new Date(now - 86_400_000).toISOString(), to: new Date(now).toISOString() };
	const [pools, rows] = yield* Effect.all(
		[
			Effect.result(Effect.flatMap(ManagementApi, (api) => api.pools)),
			breakdown("credential", range, new Map(), now),
		],
		{ concurrency: 2 },
	);
	return exposition(Result.isSuccess(pools) ? pools.success : null, rows);
});

export const metricsServer = (read: () => Promise<string>) =>
	createServer((request, response) => {
		if (request.url !== "/metrics" || request.method !== "GET") {
			response.writeHead(404).end();
			return;
		}
		void read().then(
			(body) => {
				response
					.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" })
					.end(body);
			},
			() => response.writeHead(503).end(),
		);
	});

export const metricsHost = (address: string) => {
	if (!isIPv4(address))
		throw new Error("GATEWAI_METRICS_HOST requires a tailnet or loopback IPv4 address");
	const [first, second] = address.split(".").map(Number);
	if (first === 127 || (first === 100 && second >= 64 && second <= 127)) return address;
	throw new Error("GATEWAI_METRICS_HOST requires a tailnet or loopback IPv4 address");
};
