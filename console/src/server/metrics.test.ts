import { Schema } from "effect";
import { once } from "node:events";
import { expect, test } from "vite-plus/test";

import { poolsOf } from "#/server/management/credential";
import fixture from "#/server/management/fixtures/auth-files.json";
import { AuthFiles } from "#/server/management/schema";
import { exposition, metricsHost, metricsServer } from "#/server/metrics";

test("the scrape listener serves quota by account and its console label without exposing file names or console routes", async () => {
	const pools = poolsOf(Schema.decodeUnknownSync(AuthFiles)(fixture));
	const server = metricsServer(async () => exposition(pools, []));
	server.listen(0, metricsHost("127.0.0.1"));
	try {
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("expected TCP listener");
		const base = `http://127.0.0.1:${address.port}`;
		const response = await fetch(base + "/metrics");
		expect(response.status).toBe(200);
		const body = await response.text();
		const credential = pools.credentials.find((c) => c.name === "claude-two@example.com.json");
		if (!credential) throw new Error("missing fixture");
		expect(body).toContain(
			`gatewai_quota_remaining_ratio{provider="claude",account="${credential.authIndex}",name="two@example.com",window="5-hour"} 0.83\n`,
		);
		expect(body).not.toContain(".json");
		for (const path of ["/", "/api/pools", "/ledger"])
			expect((await fetch(base + path)).status).toBe(404);
		expect(() => metricsHost("0.0.0.0")).toThrow();
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

test("each metric family has one description and type before all its account samples", () => {
	const pools = poolsOf(Schema.decodeUnknownSync(AuthFiles)(fixture));
	const credentials = pools.credentials.slice(0, 2);
	expect(credentials).toHaveLength(2);
	const body = exposition({ ...pools, credentials }, []);
	const families = new Set<string>();
	for (const block of body
		.trimEnd()
		.split(/^# HELP /m)
		.filter(Boolean)) {
		const [help, type, ...samples] = block.split("\n").filter(Boolean);
		const [name, ...description] = help.split(" ");
		expect(description.length).toBeGreaterThan(0);
		expect(families.has(name)).toBe(false);
		families.add(name);
		expect(type).toBe(`# TYPE ${name} ${name.endsWith("_total") ? "counter" : "gauge"}`);
		expect(samples.length).toBeGreaterThan(0);
		for (const sample of samples) expect(sample.startsWith(name + "{")).toBe(true);
		if (name === "gatewai_requests_total" || name === "gatewai_requests_24h")
			expect(samples).toHaveLength(2);
	}
	expect(families).toContain("gatewai_requests_total");
	expect(families).toContain("gatewai_requests_24h");
});
