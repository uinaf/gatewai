import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { ConfigProvider, Effect, Layer, ManagedRuntime } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import fc from "fast-check";
import { expect, onTestFinished, test } from "vite-plus/test";

import { runAlerts } from "#/server/alerts/run";
import { Database } from "#/server/database";
import type { Credential } from "#/server/management/credential";
import { tempDir } from "#/server/temp-dir";

type Status = Credential["status"];

const RULES = [
	{ id: "down", kind: "unhealthy" },
	{ id: "down-held", kind: "unhealthy", forMinutes: 3 },
	{ id: "cooling", kind: "cooldown", forMinutes: 1 },
] as const;

const ACCOUNTS = [
	{ provider: "codex", label: "a" },
	{ provider: "codex", label: "b" },
	{ provider: "claude", label: "a" },
] as const;

const holds = (ruleId: string, status: Status) =>
	ruleId === "cooling"
		? status === "cooling"
		: status === "disabled" || status === "error" || status === "limited";

const whatOf = (ruleId: string, status: Status) =>
	ruleId === "cooling"
		? "cooldown"
		: status === "disabled"
			? "disabled"
			: status === "limited"
				? "rate limited"
				: "refresh failed";

interface File {
	readonly name: string;
	readonly account: number;
	readonly status: Status;
}

interface Pair {
	readonly firing: boolean;
	readonly heldSince: number | null;
	readonly what: string | null;
}

interface Model {
	files: Array<File>;
	pairs: Map<string, Pair>;
	now: number;
	next: number;
}

const key = (ruleId: string, subject: string) => `${ruleId}\u0000${subject}`;
const fileName = (account: number, n: number) => {
	const { provider, label } = ACCOUNTS[account] ?? ACCOUNTS[0];
	return `${provider}-${label}-${n}.json`;
};
const accountKey = (file: File) => {
	const { provider, label } = ACCOUNTS[file.account] ?? ACCOUNTS[0];
	return `${provider}:${label}`;
};
const crossing = (state: "FIRING" | "RESOLVED", what: string | null, file: File) => {
	const { provider, label } = ACCOUNTS[file.account] ?? ACCOUNTS[0];
	return `${state} ${provider} ${what} · ${label}`;
};

const subjectOf = (files: ReadonlyArray<File>, file: File) =>
	files.filter((f) => accountKey(f) === accountKey(file)).length === 1
		? accountKey(file)
		: file.name;

const modelPass = (model: Model): Array<string> => {
	const messages: Array<string> = [];
	const { files, pairs, now } = model;
	for (const file of files) {
		const subject = subjectOf(files, file);
		if (subject === file.name) continue;
		for (const rule of RULES) {
			const moving = pairs.get(key(rule.id, file.name));
			if (!moving) continue;
			const there = pairs.get(key(rule.id, subject));
			if (!there || (moving.firing && !there.firing)) pairs.set(key(rule.id, subject), moving);
			pairs.delete(key(rule.id, file.name));
		}
	}
	const seen = new Set<string>();
	for (const rule of RULES) {
		const minutes = "forMinutes" in rule ? rule.forMinutes : 0;
		for (const file of files) {
			const k = key(rule.id, subjectOf(files, file));
			seen.add(k);
			const pair = pairs.get(k) ?? { firing: false, heldSince: null, what: null };
			const held = holds(rule.id, file.status);
			if (held && !pair.firing) {
				const since = pair.heldSince ?? now;
				if (now - since >= minutes * 60_000) {
					const what = whatOf(rule.id, file.status);
					messages.push(crossing("FIRING", what, file));
					pairs.set(k, { firing: true, heldSince: null, what });
				} else pairs.set(k, { ...pair, heldSince: since });
			} else if (!held && pair.firing) {
				messages.push(crossing("RESOLVED", pair.what, file));
				pairs.set(k, { firing: false, heldSince: null, what: null });
			} else pairs.set(k, { ...pair, heldSince: null });
		}
	}
	for (const [k, pair] of pairs) {
		if (seen.has(k)) continue;
		if (pair.firing) {
			const subject = k.split("\u0000")[1] ?? "";
			const own = /^([a-z0-9-]+):(.+)$/.exec(subject);
			messages.push(
				own ? `RESOLVED ${own[1]} ${pair.what} · ${own[2]}` : `RESOLVED ${pair.what} · ${subject}`,
			);
		}
		pairs.set(k, { firing: false, heldSince: null, what: null });
	}
	return messages;
};

const credentialOf = (file: File): Credential => ({
	...(ACCOUNTS[file.account] ?? ACCOUNTS[0]),
	name: file.name,
	authIndex: file.name,
	plan: null,
	status: file.status,
	statusMessage: null,
	cooldowns: [],
	success: 0,
	failed: 0,
	lastRefresh: null,
	recentRequests: [],
	websockets: null,
	priority: 0,
	renewsAt: null,
	quota: {
		observedAt: null,
		windows: [],
		credits: null,
		onDemand: null,
		bankedResets: null,
		plan: null,
		overage: null,
	},
});

const status = fc.constantFrom<Status>("active", "cooling", "disabled", "limited", "error");
const action = fc.oneof(
	{ arbitrary: fc.record({ tag: fc.constant("pass" as const) }), weight: 4 },
	{
		arbitrary: fc.record({
			tag: fc.constant("wait" as const),
			seconds: fc.integer({ min: 1, max: 8 }).map((n) => n * 30),
		}),
		weight: 3,
	},
	{
		arbitrary: fc.record({ tag: fc.constant("status" as const), pick: fc.nat(), status }),
		weight: 3,
	},
	{
		arbitrary: fc.record({
			tag: fc.constant("add" as const),
			account: fc.integer({ min: 0, max: ACCOUNTS.length - 1 }),
			status,
		}),
		weight: 2,
	},
	{ arbitrary: fc.record({ tag: fc.constant("remove" as const), pick: fc.nat() }), weight: 1 },
	{ arbitrary: fc.record({ tag: fc.constant("relogin" as const), pick: fc.nat() }), weight: 1 },
	{
		arbitrary: fc.record({
			tag: fc.constant("switch" as const),
			pick: fc.nat(),
			account: fc.integer({ min: 0, max: ACCOUNTS.length - 1 }),
		}),
		weight: 1,
	},
	{ arbitrary: fc.record({ tag: fc.constant("outage" as const) }), weight: 1 },
);

interface Row {
	readonly rule_id: string;
	readonly subject: string;
	readonly firing: number;
	readonly open: number;
}

const pairsWithIncidents = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	return yield* sql<Row>`
		SELECT s.rule_id, s.subject, s.firing,
			(SELECT count(*) FROM alert_incidents i
				WHERE i.rule_id = s.rule_id AND i.subject = s.subject AND i.ended_at IS NULL) AS open
		FROM alert_state s
		UNION ALL
		SELECT i.rule_id, i.subject, -1 AS firing, count(*) AS open FROM alert_incidents i
		WHERE i.ended_at IS NULL AND NOT EXISTS (
			SELECT 1 FROM alert_state s WHERE s.rule_id = i.rule_id AND s.subject = i.subject)
		GROUP BY i.rule_id, i.subject`;
});

test("each pair fires with exactly one open incident, and each crossing sends one message", async () => {
	const dir = tempDir("gatewai-alerts-model-");
	const rulesFile = join(dir, "alerts.json");
	writeFileSync(rulesFile, JSON.stringify({ rules: RULES }));
	let sent: Array<{ text: string }> = [];
	const client = HttpClient.make((request) => {
		if (request.body._tag === "Uint8Array" && request.url.includes("/sendMessage")) {
			sent.push(JSON.parse(new TextDecoder().decode(request.body.body)));
		}
		return Effect.succeed(HttpClientResponse.fromWeb(request, new Response("{}", { status: 200 })));
	});
	const runtime = ManagedRuntime.make(
		Layer.mergeAll(Database, Layer.succeed(HttpClient.HttpClient, client)).pipe(
			Layer.provideMerge(
				ConfigProvider.layer(
					ConfigProvider.fromUnknown({
						GATEWAI_DB_PATH: ":memory:",
						GATEWAI_ALERTS_FILE: rulesFile,
						GATEWAI_TELEGRAM_BOT_TOKEN: "fake-token",
						GATEWAI_TELEGRAM_CHAT_ID: "42",
					}),
				),
			),
		),
	);
	onTestFinished(() => runtime.dispose());
	const reset = Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`DELETE FROM alert_state`;
		yield* sql`DELETE FROM alert_incidents`;
		yield* sql`DELETE FROM collector_state`;
		yield* sql`DELETE FROM sqlite_sequence`;
	});
	await fc.assert(
		fc.asyncProperty(fc.array(action, { maxLength: 60, size: "max" }), async (actions) => {
			sent = [];
			await runtime.runPromise(reset);
			const model: Model = {
				files: [],
				pairs: new Map(),
				now: Date.parse("2026-10-01T00:00:00Z"),
				next: 0,
			};
			const firingInModel = () =>
				[...model.pairs].filter(([, p]) => p.firing).map(([k]) => k.replace("\u0000", " "));
			for (const step of actions) {
				const index = "pick" in step ? step.pick % Math.max(model.files.length, 1) : -1;
				const file = model.files[index];
				switch (step.tag) {
					case "wait":
						model.now += step.seconds * 1000;
						break;
					case "add":
						model.files.push({
							name: fileName(step.account, model.next++),
							account: step.account,
							status: step.status,
						});
						break;
					case "status":
						if (file) model.files[index] = { ...file, status: step.status };
						break;
					case "remove":
						if (file) model.files.splice(index, 1);
						break;
					case "relogin":
						if (file) model.files[index] = { ...file, name: fileName(file.account, model.next++) };
						break;
					case "switch":
						if (file) model.files[index] = { ...file, account: step.account };
						break;
					case "outage":
					case "pass": {
						const now = new Date(model.now).toISOString();
						const before = sent.length;
						const pools =
							step.tag === "pass"
								? { observedAt: now, credentials: model.files.map(credentialOf) }
								: null;
						await runtime.runPromise(runAlerts(pools, now));
						const expected = step.tag === "pass" ? modelPass(model) : [];
						const messages = sent.slice(before).map(({ text }) => {
							const [head, who] = text.split("\n");
							const title = /^(🔴|✅) <b>(.*)<\/b>$/u.exec(head ?? "");
							return `${title?.[1] === "🔴" ? "FIRING" : "RESOLVED"} ${title?.[2]} · ${who}`;
						});
						expect(messages.sort()).toEqual(expected.sort());
						const rows = await runtime.runPromise(pairsWithIncidents);
						expect(rows.filter((r) => Number(r.open) !== (r.firing === 1 ? 1 : 0))).toEqual([]);
						expect(
							rows
								.filter((r) => r.firing === 1)
								.map((r) => `${r.rule_id} ${r.subject}`)
								.sort(),
						).toEqual(firingInModel().sort());
					}
				}
			}
		}),
		{
			examples: [
				[
					[
						{ tag: "add", account: 0, status: "active" },
						{ tag: "add", account: 2, status: "disabled" },
						{ tag: "add", account: 0, status: "disabled" },
						{ tag: "pass" },
						{ tag: "remove", pick: 1 },
						{ tag: "switch", pick: 1, account: 2 },
						{ tag: "pass" },
					],
				],
				[
					[
						{ tag: "add", account: 0, status: "disabled" },
						{ tag: "pass" },
						{ tag: "remove", pick: 0 },
						{ tag: "pass" },
					],
				],
				[
					[
						{ tag: "add", account: 0, status: "error" },
						{ tag: "pass" },
						{ tag: "wait", seconds: 150 },
						{ tag: "status", pick: 0, status: "active" },
						{ tag: "pass" },
						{ tag: "status", pick: 0, status: "error" },
						{ tag: "pass" },
						{ tag: "wait", seconds: 90 },
						{ tag: "pass" },
						{ tag: "wait", seconds: 90 },
						{ tag: "pass" },
					],
				],
			],
		},
	);
});
