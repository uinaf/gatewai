import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import records from "../src/server/management/fixtures/usage-queue.json" with { type: "json" };

await test("shutdown finishes a consumed batch and collection resumes after restart", async () => {
	const root = mkdtempSync(join(tmpdir(), "gatewai-stop-"));
	const path = join(root, "ledger.sqlite");
	const events = new EventEmitter();
	let pops = 0;
	const deliveryId = "019407b8-9666-75a8-b5ec-802e2eea8834";
	const delivery = {
		request_id: deliveryId,
		client_hash: "b".repeat(64),
		timestamp: new Date().toISOString(),
		provider: "test",
		model: "test",
	};
	const acknowledgements: unknown[] = [];
	const gateway = createServer((req, res) => {
		res.setHeader("content-type", "application/json");
		if (req.url === "/v8/management/observability/usage/queue/ack") {
			let body = "";
			req.setEncoding("utf8");
			req.on("data", (chunk: string) => {
				body += chunk;
			});
			req.on("end", () => {
				const db = new DatabaseSync(path, { readOnly: true });
				try {
					const row = db
						.prepare("SELECT client_hash FROM requests WHERE request_id=?")
						.get(deliveryId);
					acknowledgements.push([req.method, JSON.parse(body), row?.client_hash]);
				} finally {
					db.close();
				}
				if (acknowledgements.length === 1) res.destroy();
				else res.end('{"acknowledged":true}');
			});
			return;
		}
		if (req.url?.startsWith("/v8/management/observability/usage/queue?")) {
			assert.equal(req.headers["x-gatewai-delivery"], "1");
			pops++;
			events.emit("batch", res);
		} else res.end('{"files":[]}');
	});
	try {
		gateway.listen(0, "127.0.0.1");
		await once(gateway, "listening");
		const address = gateway.address();
		assert.ok(address && typeof address === "object");
		const endpoint = `http://127.0.0.1:${address.port}/v8/management`;
		for (const id of ["first", "second", deliveryId, deliveryId]) {
			const batch = new Promise<ServerResponse>((resolve) => events.once("batch", resolve));
			const listening = once(events, "listening");
			const draining = once(events, "draining");
			const child = spawn(process.execPath, ["src/host.ts"], {
				env: {
					HOST: "127.0.0.1",
					PORT: "0",
					GATEWAI_DB_PATH: path,
					GATEWAI_MANAGEMENT_KEY: "fixture",
					GATEWAI_MANAGEMENT_URL: endpoint,
				},
				stdio: ["ignore", "pipe", "inherit"],
			});
			const exited = once(child, "exit");
			let output = "";
			child.stdout.on("data", (chunk: Buffer) => {
				output += chunk.toString();
				if (output.includes("gatewai-console listening")) events.emit("listening");
				if (output.includes("gatewai-console draining")) events.emit("draining");
			});
			const deadline = AbortSignal.timeout(20_000);
			deadline.onabort = () => child.kill("SIGKILL");
			try {
				const ready = Promise.all([batch, listening]);
				const result = await Promise.race([ready, exited.then(() => null)]);
				assert.ok(result, output);
				child.kill("SIGTERM");
				await Promise.race([draining, exited]);
				result[0].end(
					JSON.stringify(
						id === deliveryId
							? { records: [delivery], storage_error: false }
							: [{ ...records[0], request_id: id, timestamp: new Date().toISOString() }],
					),
				);
				assert.deepEqual(await exited, [0, null], output);
			} finally {
				deadline.onabort = null;
				if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
				await exited;
			}
		}
		assert.equal(pops, 4);
		assert.deepEqual(acknowledgements, Array(2).fill(["POST", [deliveryId], delivery.client_hash]));
		const db = new DatabaseSync(path, { readOnly: true });
		try {
			const rows = db.prepare("SELECT request_id FROM requests ORDER BY request_id").all();
			assert.deepEqual(
				rows.map((row) => row.request_id),
				[deliveryId, "first", "second"],
			);
			assert.equal(
				db.prepare("SELECT value FROM collector_state WHERE key='rows_written'").get()?.value,
				"3",
			);
		} finally {
			db.close();
		}
	} finally {
		gateway.closeAllConnections();
		gateway.close();
		rmSync(root, { recursive: true, force: true });
	}
});
