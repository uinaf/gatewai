import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const host = "127.0.0.1";
const binary = process.argv[2];
assert.ok(binary, "pass the path to a built gateway");
const base = "/v8/management";
const queue = `${base}/observability/usage/queue`;
const headers = { authorization: "Bearer synthetic", "x-gatewai-delivery": "1" };

async function listen(server: Server) {
	server.listen(0, host);
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address === "object");
	return address.port;
}

async function freePort() {
	const server = createServer();
	const port = await listen(server);
	server.close();
	await once(server, "close");
	return port;
}

async function stop(child: ChildProcess) {
	if (child.exitCode !== null || child.signalCode !== null) return;
	const exit = once(child, "exit");
	child.kill();
	const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
	await exit;
	clearTimeout(timer);
}

async function ready(url: string, child: ChildProcess) {
	for (let i = 0; i < 100; i++) {
		assert.equal(child.exitCode, null, "process exited during startup");
		const response = await fetch(url, { headers }).catch(() => undefined);
		if (response?.ok) return;
		await delay(50);
	}
	assert.fail(`startup failed: ${url}`);
}

function checkLedger(path: string, id: string) {
	const db = new DatabaseSync(path, { readOnly: true });
	try {
		assert.deepEqual(
			db
				.prepare("SELECT request_id FROM requests")
				.all()
				.map((row) => row.request_id),
			[id],
		);
		assert.deepEqual(
			db
				.prepare("SELECT id FROM usage_receipts")
				.all()
				.map((row) => row.id),
			[id],
		);
		assert.equal(
			db.prepare("SELECT value FROM collector_state WHERE key='rows_written'").get()?.value,
			"1",
		);
	} finally {
		db.close();
	}
}

for (const lost of ["request", "response"]) {
	await test(
		`v8 delivery survives lost acknowledgement ${lost}`,
		{ timeout: 30_000 },
		async (t) => {
			const root = mkdtempSync(join(tmpdir(), "gatewai-v8-"));
			const ledger = join(root, "ledger.sqlite");
			const upstream = createServer((req, res) => {
				res.setHeader("content-type", "application/json");
				if (req.headers.authorization !== "Bearer synthetic-provider") res.writeHead(401);
				res.end(
					JSON.stringify({
						id: "chatcmpl-fixture",
						object: "chat.completion",
						model: "fixture",
						choices: [
							{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
						],
						usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
					}),
				);
			});
			const provider = `http://${host}:${await listen(upstream)}`;
			const port = await freePort();
			const gateway = `http://${host}:${port}`;
			writeFileSync(
				join(root, "config.yaml"),
				JSON.stringify({
					"config-version": 8,
					server: { host, port },
					management: { "disable-control-panel": true },
					oauth: { "auth-dir": join(root, "auth") },
					access: { "api-keys": ["synthetic-client"] },
					observability: { usage: { "usage-statistics-enabled": true } },
					"api-keys": {
						"openai-compatibility": [
							{
								name: "example",
								"base-url": `${provider}/v1`,
								keys: [{ "api-key": "synthetic-provider" }],
								models: [{ name: "fixture", alias: "fixture" }],
							},
						],
					},
				}),
			);
			const api = spawn(resolve(binary), ["--config", "config.yaml", "--local-model"], {
				cwd: root,
				env: {
					HOME: root,
					MANAGEMENT_PASSWORD: "synthetic",
					GATEWAI_USAGE_DB: join(root, "queue.db"),
				},
				stdio: ["ignore", "ignore", "inherit"],
			});
			const events = new EventEmitter();
			const failures: unknown[] = [];
			let restarted = false;
			let acknowledgements = 0;
			const blocked: string[] = [];
			const proxy = createServer((req, res) => {
				const path = req.url ?? "";
				if (!path.startsWith(`${base}/`)) {
					blocked.push(path);
					res.writeHead(404).end();
					return;
				}
				const forward = async () => {
					let body = "";
					for await (const chunk of req) body += String(chunk);
					const ack = path === `${queue}/ack`;
					if (ack) {
						acknowledgements++;
						assert.equal(req.method, "POST");
						assert.deepEqual(JSON.parse(body), [id]);
						checkLedger(ledger, id);
						if (!restarted && lost === "request") {
							res.destroy();
							events.emit("lost");
							return;
						}
					}
					const response = await fetch(gateway + path, {
						method: req.method ?? "GET",
						headers: {
							authorization: req.headers.authorization ?? "",
							"x-gatewai-delivery": String(req.headers["x-gatewai-delivery"] ?? ""),
							"content-type": "application/json",
						},
						...(body && { body }),
					});
					const text = await response.text();
					assert.equal(response.status, 200, path);
					if (ack && !restarted) {
						res.destroy();
						events.emit("lost");
						return;
					}
					res.setHeader("content-type", "application/json");
					res.end(text);
					if (restarted && (ack || (lost === "response" && path.startsWith(`${queue}?`))))
						events.emit("recovered");
				};
				void forward().catch((error: unknown) => {
					res.destroy();
					failures.push(error);
					events.emit(restarted ? "recovered" : "lost");
				});
			});
			const endpoint = `http://${host}:${await listen(proxy)}${base}`;
			const consolePort = await freePort();
			const origin = `http://${host}:${consolePort}`;
			const start = () =>
				spawn(process.execPath, ["src/host.ts"], {
					env: {
						HOST: host,
						PORT: String(consolePort),
						GATEWAI_DB_PATH: ledger,
						GATEWAI_MANAGEMENT_URL: endpoint,
						GATEWAI_MANAGEMENT_KEY: "synthetic",
					},
					stdio: ["ignore", "ignore", "inherit"],
				});
			let child: ChildProcess | undefined;
			t.after(async () => {
				if (child) await stop(child);
				await stop(api);
				proxy.close();
				upstream.close();
				rmSync(root, { recursive: true, force: true });
			});
			await ready(gateway + queue, api);
			const completion = await fetch(`${gateway}/v1/chat/completions`, {
				method: "POST",
				headers: { authorization: "Bearer synthetic-client", "content-type": "application/json" },
				body: JSON.stringify({ model: "fixture", messages: [{ role: "user", content: "test" }] }),
			});
			assert.equal(completion.status, 200, await completion.text());
			const pending = async () => {
				const response = await fetch(gateway + queue + "?count=500", { headers });
				const batch = (await response.json()) as {
					records: Array<{ request_id: string; auth_index: string }>;
					storage_error: boolean;
				};
				assert.equal(batch.storage_error, false);
				return batch.records;
			};
			const records = await pending();
			assert.equal(records.length, 1);
			const id = records[0].request_id;
			const readIds = async () => (await pending()).map((record) => record.request_id);
			const config = await fetch(`${gateway}${base}/config/access/api-keys`, { headers });
			assert.deepEqual(await config.json(), ["synthetic-client"]);
			const quota = await fetch(`${gateway}${base}/requests/api-call`, {
				method: "POST",
				headers: { ...headers, "content-type": "application/json" },
				body: JSON.stringify({
					auth_index: records[0].auth_index,
					method: "GET",
					url: `${provider}/quota`,
					header: { Authorization: "Bearer $TOKEN$" },
				}),
			});
			assert.equal(quota.status, 200);
			assert.equal(((await quota.json()) as { status_code: number }).status_code, 200);
			const first = once(events, "lost", { signal: t.signal });
			child = start();
			await first;
			await stop(child);
			assert.deepEqual(failures, []);
			checkLedger(ledger, id);
			assert.deepEqual(await readIds(), lost === "request" ? [id] : []);
			restarted = true;
			const recovered = once(events, "recovered", { signal: t.signal });
			child = start();
			await recovered;
			await ready(`${origin}/healthz`, child);
			for (const path of ["/", "/ledger", "/api/views/pools", "/api/views/ledger?preset=24h"]) {
				const response = await fetch(origin + path);
				assert.equal(response.status, 200, path);
			}
			await stop(child);
			assert.deepEqual(failures, []);
			assert.deepEqual(await readIds(), []);
			assert.equal(acknowledgements, lost === "request" ? 2 : 1);
			assert.deepEqual(blocked, []);
			checkLedger(ledger, id);
		},
	);
}
