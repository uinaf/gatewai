import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { ConfigProvider, Effect, Fiber, Layer, Logger, Schema } from "effect";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { expect, test } from "vite-plus/test";

import { evaluate, subjectsOf } from "#/server/alerts/evaluate";
import { AlertRules } from "#/server/alerts/rules";
import { runAlerts } from "#/server/alerts/run";
import { listIncidents, readStates } from "#/server/alerts/store";
import { Database } from "#/server/database";
import { ClientLabels } from "#/server/ledger/clients";
import {
	insertRequests,
	recordQuotaSnapshot,
	toRow,
	writeCollectorState,
} from "#/server/ledger/store";
import { type Credential, poolsOf } from "#/server/management/credential";
import { withClaudeUsage, type ClaudeUsage } from "#/server/management/claude";
import { readExternalCredentials, withExternalCredentials } from "#/server/management/external";
import authFiles from "#/server/management/fixtures/auth-files.json";
import usageQueue from "#/server/management/fixtures/usage-queue.json";
import { AuthFiles, UsageRecord } from "#/server/management/schema";
import { tempDir } from "#/server/temp-dir";
import { alertsView } from "#/server/views/alerts";

const usageRecords = usageQueue.map((record) => Schema.decodeUnknownSync(UsageRecord)(record));
const pools = poolsOf(Schema.decodeUnknownSync(AuthFiles)(authFiles));
const codex = pools.credentials.find((c) => c.name === "codex-two@example.com.json");
if (!codex) throw new Error("fixture missing codex");

const withWeekly = (credential: Credential, usedPercent: number): Credential => ({
	...credential,
	quota: {
		...credential.quota,
		observedAt: "2026-09-16T00:00:00Z",
		windows: credential.quota.windows.map((w) =>
			w.label === "weekly" ? { ...w, usedPercent } : w,
		),
	},
});

const rule = {
	id: "codex-weekly-low",
	kind: "remaining" as const,
	scope: "provider:codex",
	window: "weekly",
	remainingBelow: 10,
};

test("an alert follows the account across file names unless two files claim the same account", () => {
	const renamed = { ...codex, name: "renamed.json" };
	const twin = { ...codex, name: "twin.json" };
	const account = `${codex.provider}:${codex.label}`;
	expect([...subjectsOf([renamed])]).toEqual([["renamed.json", account]]);
	expect([...subjectsOf([renamed, twin])]).toEqual([
		["renamed.json", "renamed.json"],
		["twin.json", "twin.json"],
	]);
});

test("a threshold rule fires at the crossing, ignores jitter inside the margin, and clears above it", () => {
	const at = (used: number, firing: boolean) =>
		evaluate(
			[rule],
			{
				credentials: [withWeekly(codex, used)],
				lastPopAt: null,
				startedAt: null,
				now: "2026-09-16T00:00:00Z",
			},
			() => firing,
		).find((r) => r.condition.credential?.name === codex.name)?.firing;
	expect(at(85, false)).toBe(false);
	expect(at(91, false)).toBe(true);
	expect(at(89, true)).toBe(true);
	expect(at(84, true)).toBe(false);
});

test("a reading whose window already reset holds the state instead of flapping", () => {
	const at = (used: number, resetsAt: string, firing: boolean) =>
		evaluate(
			[rule],
			{
				credentials: [
					{
						...codex,
						quota: {
							...codex.quota,
							observedAt: "2026-09-25T07:01:30Z",
							windows: codex.quota.windows.map((w) =>
								w.label === "weekly" ? { ...w, usedPercent: used, resetsAt } : w,
							),
						},
					},
				],
				lastPopAt: null,
				startedAt: null,
				now: "2026-09-25T07:01:30Z",
			},
			() => firing,
		).find((r) => r.condition.credential?.name === codex.name)?.firing;
	expect(at(98, "2026-09-25T06:59:59Z", false)).toBe(false);
	expect(at(98, "2026-09-25T06:59:59Z", true)).toBe(true);
	expect(at(3, "2026-09-25T11:59:59Z", true)).toBe(false);
	expect(at(98, "2026-09-25T11:59:59Z", false)).toBe(true);
	expect(at(3, "2026-09-25T07:01:30Z", true)).toBe(true);
});

test("a fresh collector is not stalled until its minutes have passed", () => {
	const stalled = [{ id: "stalled", kind: "stalled" as const, minutes: 15 }];
	const at = (startedAt: string | null, now: string) =>
		evaluate(stalled, { credentials: [], lastPopAt: null, startedAt, now }, () => false)[0]?.firing;
	expect(at("2026-09-16T00:00:00Z", "2026-09-16T00:05:00Z")).toBe(false);
	expect(at("2026-09-16T00:00:00Z", "2026-09-16T00:16:00Z")).toBe(true);
	expect(at(null, "2026-09-16T00:00:00Z")).toBe(true);
});

test("cooldown and stalled rules read status and collector age; provider and credential scopes narrow unhealthy", () => {
	const rules = [
		{ id: "cooldown", kind: "cooldown" as const },
		{ id: "unhealthy", kind: "unhealthy" as const, scope: "provider:claude" },
		{ id: "pinned", kind: "unhealthy" as const, scope: "credential:codex-one@example.com.json" },
		{ id: "stalled", kind: "stalled" as const, minutes: 15 },
	];
	const results = evaluate(
		rules,
		{
			credentials: pools.credentials,
			lastPopAt: "2026-09-16T00:00:00Z",
			startedAt: null,
			now: "2026-09-16T00:20:00Z",
		},
		() => false,
	);
	const firing = results
		.filter((r) => r.firing)
		.map((r) => `${r.condition.ruleId}:${r.condition.credential?.name ?? r.condition.subject}`);
	expect(firing).toEqual(["cooldown:claude-two@example.com.json", "stalled:collector"]);
	const credentialsOf = (ruleId: string) =>
		results.filter((r) => r.condition.ruleId === ruleId).map((r) => r.condition.credential?.name);
	expect(credentialsOf("unhealthy")).toHaveLength(3);
	expect(credentialsOf("pinned")).toEqual(["codex-one@example.com.json"]);
});

test("a cooling account without a cooldown record still reads as cooling", () => {
	const cooling = pools.credentials.find((credential) => credential.status === "cooling");
	if (!cooling) throw new Error("the fixture has no cooling account");
	const [result] = evaluate(
		[{ id: "cooldown", kind: "cooldown" }],
		{
			credentials: [{ ...cooling, cooldowns: [] }],
			lastPopAt: null,
			startedAt: null,
			now: "2026-09-16T00:20:00Z",
		},
		() => false,
	);
	expect(result).toMatchObject({
		firing: true,
		condition: {
			detail: `${cooling.label} cooling`,
			reading: { _tag: "Cooling", cooling: true },
		},
	});
});

interface Post {
	readonly url: string;
	readonly body: string;
}

const isMessage = (post: Post) => post.url.includes("/sendMessage");

const testEnv = (options: {
	readonly rules: ReadonlyArray<unknown>;
	readonly telegram?: boolean;
	readonly status?: (post: Post) => number | "unreachable";
	readonly persistent?: boolean;
}) => {
	const dir = tempDir("gatewai-alerts-");
	writeFileSync(join(dir, "alerts.json"), JSON.stringify({ rules: options.rules }));
	const posts: Array<Post> = [];
	const client = HttpClient.make((request) => {
		const post = {
			url: request.url,
			body: request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "",
		};
		posts.push(post);
		const status = options.status?.(post) ?? 200;
		return status === "unreachable"
			? Effect.fail(
					new HttpClientError.HttpClientError({
						reason: new HttpClientError.TransportError({ request }),
					}),
				)
			: Effect.succeed(HttpClientResponse.fromWeb(request, new Response("{}", { status })));
	});
	const telegram = options.telegram
		? {
				GATEWAI_TELEGRAM_BOT_TOKEN: "1:bot-token",
				GATEWAI_TELEGRAM_CHAT_ID: "42",
			}
		: {};
	const env = Layer.mergeAll(Database, Layer.succeed(HttpClient.HttpClient, client)).pipe(
		Layer.provideMerge(
			ConfigProvider.layer(
				ConfigProvider.fromUnknown({
					GATEWAI_DB_PATH: options.persistent ? join(dir, "a.sqlite") : ":memory:",
					GATEWAI_ALERTS_FILE: join(dir, "alerts.json"),
					GATEWAI_HOST_LABEL: "eu",
					GATEWAI_CONSOLE_URL: "https://console.test/",
					...telegram,
				}),
			),
		),
	);
	return {
		env,
		file: join(dir, "alerts.json"),
		posts,
		messages: () => posts.filter(isMessage),
		heartbeats: () => posts.filter((post) => !isMessage(post)),
	};
};

test("runAlerts opens one incident per crossing, sends it once without retrying, and posts the latest state to the heartbeat every pass", async () => {
	let sends = 0;
	const { env, posts, messages, heartbeats } = testEnv({
		rules: [{ ...rule, heartbeat: "https://hb.test/abc" }],
		telegram: true,
		status: (post) => (isMessage(post) && sends++ === 0 ? 503 : 200),
	});
	const result = await Effect.gen(function* () {
		yield* writeCollectorState({ last_pop_at: "2026-09-16T00:00:00Z" });
		const run = (used: number, now: string) =>
			runAlerts({ observedAt: now, credentials: [withWeekly(codex, used)] }, now);
		const a = yield* run(85, "2026-09-16T00:00:00Z");
		const b = yield* run(92, "2026-09-16T00:01:00Z");
		const c = yield* run(92, "2026-09-16T00:02:00Z");
		const d = yield* run(90, "2026-09-16T00:03:00Z");
		const e = yield* run(0, "2026-09-16T00:04:00Z");
		const states = yield* readStates;
		const incidents = yield* listIncidents(1, 10);
		return { runs: [a, b, c, d, e], states, incidents };
	}).pipe(Effect.provide(env), Effect.runPromise);
	expect(result.runs.map((r) => [r.fired, r.cleared])).toEqual([
		[0, 0],
		[1, 0],
		[0, 0],
		[0, 0],
		[0, 1],
	]);
	expect(heartbeats().map((post) => post.url)).toEqual([
		"https://hb.test/abc",
		"https://hb.test/abc/fail",
		"https://hb.test/abc/fail",
		"https://hb.test/abc/fail",
		"https://hb.test/abc",
	]);
	expect(heartbeats()[1]?.body).toBe(`weekly remaining 8% on ${codex.label}`);
	expect(heartbeats()[3]?.body).toBe(`weekly remaining 10% on ${codex.label}`);
	expect(messages().map((post) => post.url)).toEqual([
		"https://api.telegram.org/bot1:bot-token/sendMessage",
		"https://api.telegram.org/bot1:bot-token/sendMessage",
	]);
	expect(messages().map((post) => JSON.parse(post.body))).toMatchObject([
		{ chat_id: "42", parse_mode: "HTML", disable_notification: false },
		{ chat_id: "42", parse_mode: "HTML", disable_notification: true },
	]);
	expect(posts.slice(1, 3).map(isMessage), "a slow message never delays the heartbeat").toEqual([
		false,
		true,
	]);
	expect(posts.some((post) => post.body.includes("bot-token"))).toBe(false);
	expect(result.incidents.total).toBe(1);
	expect(result.incidents.rows[0]).toMatchObject({
		rule_id: rule.id,
		what: "weekly low",
		started_at: "2026-09-16T00:01:00Z",
		ended_at: "2026-09-16T00:04:00Z",
	});
	expect(result.states[0]?.firing).toBe(false);
	expect(result.states[0]?.last_fired).toBe("2026-09-16T00:01:00Z");
});

test("a rule that stays clear keeps the latest evaluated detail", async () => {
	const { env } = testEnv({ rules: [rule] });
	const states = await Effect.gen(function* () {
		yield* runAlerts(
			{ observedAt: "x", credentials: [withWeekly(codex, 85)] },
			"2026-09-16T00:00:00Z",
		);
		yield* runAlerts(
			{ observedAt: "x", credentials: [withWeekly(codex, 80)] },
			"2026-09-16T00:01:00Z",
		);
		return yield* readStates;
	}).pipe(Effect.provide(env), Effect.runPromise);
	expect(states).toHaveLength(1);
	expect(states[0]).toMatchObject({
		firing: false,
		since: "2026-09-16T00:00:00Z",
		detail: `weekly remaining 20% on ${codex.label}`,
	});
});

test("a message names the rule and credential, how the pair resolved, and what to do about it", async () => {
	const { env, messages } = testEnv({
		rules: [{ id: "refresh-failed", kind: "unhealthy" }],
		telegram: true,
	});
	const failing = { ...codex, status: "error" as const, statusMessage: "refresh token <expired>." };
	await Effect.gen(function* () {
		yield* runAlerts({ observedAt: "x", credentials: [failing] }, "2026-10-04T14:00:00Z");
		yield* runAlerts({ observedAt: "x", credentials: [] }, "2026-10-04T14:01:00Z");
	}).pipe(Effect.provide(env), Effect.runPromise);
	const [fired, removed] = messages().map((post) => JSON.parse(post.body).text as string);
	const open = `<a href="https://console.test/ledger?credential=${encodeURIComponent(codex.name)}&amp;preset=7d">open</a>`;
	expect(fired).toBe(
		[
			"🔴 <b>codex refresh failed</b>",
			codex.label,
			"error: refresh token &lt;expired&gt;.",
			"Run the codex login again on the gateway host.",
			`unavailable · ${open}`,
		].join("\n"),
	);
	expect(removed).toBe(
		[
			"✅ <b>codex refresh failed</b>",
			codex.label,
			"account removed after 1m",
			`unavailable · ${open}`,
		].join("\n"),
	);
});

test("a banked reset sends one message in its last hour and none when it is used or expires", async () => {
	const { env, messages } = testEnv({
		rules: [{ id: "reset-expiring", kind: "reset-expiry", leadMinutes: 60 }],
		telegram: true,
	});
	const banked = (expiresAt: string | null): Credential => ({
		...codex,
		quota: {
			...codex.quota,
			bankedResets: expiresAt ? { available: 1, expiresAt } : null,
		},
	});
	const first = "2026-12-25T07:59:00Z";
	const later = "2027-03-09T07:59:00Z";
	const runs = await Effect.gen(function* () {
		const run = (now: string, expiresAt: string | null) =>
			runAlerts({ observedAt: now, credentials: [banked(expiresAt)] }, now);
		return [
			yield* run("2026-12-25T06:58:00Z", first),
			yield* run("2026-12-25T06:59:00Z", first),
			yield* run("2026-12-25T07:30:00Z", first),
			yield* run("2026-12-25T07:59:00Z", first),
			yield* run("2026-12-25T08:05:00Z", later),
			yield* run("2027-03-09T07:00:00Z", later),
			yield* run("2027-03-09T07:10:00Z", null),
		];
	}).pipe(Effect.provide(env), Effect.runPromise);
	expect(runs.map((r) => [r.fired, r.cleared])).toEqual([
		[0, 0],
		[1, 0],
		[0, 0],
		[0, 1],
		[0, 0],
		[1, 0],
		[0, 1],
	]);
	const texts = messages().map((post) => JSON.parse(post.body).text as string);
	expect(texts).toHaveLength(2);
	expect(texts[0]).toContain("🔴 <b>codex banked reset expiring</b>");
	expect(texts[0]).toContain(codex.label);
	expect(texts[0]).toContain("expires in 1h");
	expect(texts[1]).toContain("expires in 59m");
});

test("an account keeps one incident across the upgrade from file-name subjects and a rename", async () => {
	const { env, messages } = testEnv({ rules: [rule], telegram: true });
	const result = await Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`INSERT INTO alert_state (rule_id, subject, firing, since, last_fired, detail, reading)
			VALUES (${rule.id}, ${codex.name}, 1, '2026-09-16T00:00:00Z', '2026-09-16T00:00:00Z', 'weekly remaining 5%',
				'{"_tag":"Remaining","percent":5}')`;
		yield* sql`INSERT INTO alert_incidents (rule_id, subject, what, detail, started_at)
			VALUES (${rule.id}, ${codex.name}, 'weekly low', 'weekly remaining 5%', '2026-09-16T00:00:00Z')`;
		const upgraded = yield* runAlerts(
			{ observedAt: "x", credentials: [withWeekly(codex, 95)] },
			"2026-09-16T00:01:00Z",
		);
		const renamed = { ...withWeekly(codex, 95), name: "codex-1a2b3c4d-two@example.com.json" };
		const relogged = yield* runAlerts(
			{ observedAt: "x", credentials: [renamed] },
			"2026-09-16T00:02:00Z",
		);
		return { upgraded, relogged, incidents: yield* listIncidents(1, 10) };
	}).pipe(Effect.provide(env), Effect.runPromise);
	expect([result.upgraded, result.relogged]).toEqual([
		{ fired: 0, cleared: 0 },
		{ fired: 0, cleared: 0 },
	]);
	expect(result.incidents.total).toBe(1);
	expect(result.incidents.rows[0]).toMatchObject({
		subject: `codex:${codex.label}`,
		ended_at: null,
	});
	expect(messages()).toEqual([]);
});

test("a failed heartbeat post is retried on the next pass", async () => {
	let down = true;
	const { env, heartbeats } = testEnv({
		rules: [{ ...rule, heartbeat: "https://hb.test/abc" }],
		status: () => (down ? 503 : 200),
	});
	const states = await Effect.gen(function* () {
		yield* runAlerts(
			{ observedAt: "x", credentials: [withWeekly(codex, 95)] },
			"2026-09-16T00:01:00Z",
		);
		down = false;
		yield* runAlerts(
			{ observedAt: "x", credentials: [withWeekly(codex, 95)] },
			"2026-09-16T00:02:00Z",
		);
		return yield* readStates;
	}).pipe(Effect.provide(env), Effect.runPromise);
	expect(heartbeats().map((post) => post.url)).toEqual([
		"https://hb.test/abc/fail",
		"https://hb.test/abc/fail",
	]);
	expect(states[0]?.firing).toBe(true);
});

test("unknown quota never sends a healthy heartbeat, even alongside a healthy account", async () => {
	const { env, heartbeats } = testEnv({
		rules: [
			{ ...rule, heartbeat: "https://hb.test/low" },
			{ ...exhaustion, heartbeat: "https://hb.test/forecast" },
			{ ...unused, heartbeat: "https://hb.test/unused" },
			{ id: "storage", kind: "usage-storage", heartbeat: "https://hb.test/storage" },
		],
	});
	const healthy = reading(1, 10);
	const missing = {
		...codex,
		name: "other",
		label: "other",
		quota: { ...codex.quota, windows: [] },
	};
	await Effect.gen(function* () {
		yield* writeCollectorState({ last_pop_at: hour(0) });
		yield* runAlerts(null, hour(0));
		yield* writeCollectorState({ last_pop_at: hour(1) });
		yield* runAlerts({ observedAt: hour(1), credentials: [healthy, missing] }, hour(1));
		expect(
			(yield* readStates).find((s) => s.credential === "other" && s.rule_id === rule.id)?.reading
				._tag,
		).toBe("Pending");
		yield* writeCollectorState({ last_pop_at: hour(2) });
		yield* runAlerts({ observedAt: hour(2), credentials: [reading(2, 10, 2)] }, hour(2));
		yield* writeCollectorState({ last_pop_at: hour(3) });
		yield* runAlerts({ observedAt: hour(3), credentials: [reading(3, 10)] }, hour(3));
		yield* writeCollectorState({ last_pop_at: hour(4) });
		yield* runAlerts(null, hour(4));
		expect(
			(yield* readStates).find((s) => s.rule_id === rule.id && s.credential === codex.name)?.reading
				._tag,
		).toBe("Pending");
	}).pipe(Effect.provide(env), Effect.runPromise);
	expect(heartbeats().map((p) => p.url)).toEqual([
		"https://hb.test/storage",
		"https://hb.test/storage",
		"https://hb.test/storage",
		"https://hb.test/low",
		"https://hb.test/storage",
		"https://hb.test/storage",
	]);
});

test("invalid entries preserve incidents and expose only positions while independent rules run", async () => {
	const secret = "private-fixture";
	const heartbeat = `https://hb.test/${secret}`;
	const { file, env, posts } = testEnv({ rules: [{ ...rule, heartbeat }] });
	const logs: unknown[] = [];
	await Effect.gen(function* () {
		yield* runAlerts({ observedAt: hour(0), credentials: [reading(0, 95)] }, hour(0));
		posts.length = 0;
		const storage = { id: "storage", kind: "usage-storage", heartbeat: "https://hb.test/storage" };
		writeFileSync(
			file,
			JSON.stringify({
				$schema: "https://schema.test/alerts",
				rules: [
					{ ...rule, heartbeat, remainingBelow: 101 },
					{ ...storage, id: "duplicate", heartbeat },
					{ id: "duplicate", kind: secret },
					storage,
				],
			}),
		);
		yield* writeCollectorState({ last_pop_at: hour(1) });
		yield* runAlerts({ observedAt: hour(1), credentials: [] }, hour(1));
		const view = yield* alertsView(1, null);
		expect(view.error).toContain("1, 2, 3");
		expect(view.incidents[0]).toMatchObject({ ended_at: null, retired: false });
		expect(JSON.stringify(view)).not.toContain(secret);
		expect(posts.map((p) => p.url)).toEqual([storage.heartbeat]);
		writeFileSync(file, `{"rules":["${secret}"`);
		yield* runAlerts(null, hour(2));
		expect((yield* alertsView(1, null)).error).toContain("JSON");
		unlinkSync(file);
		expect((yield* alertsView(1, null)).error).toBe("cannot read GATEWAI_ALERTS_FILE");
		expect(posts).toHaveLength(1);
	}).pipe(
		Effect.provide(env),
		Effect.provide(Logger.layer([Logger.make(({ message }) => logs.push(message))])),
		Effect.runPromise,
	);
	expect(JSON.stringify(logs)).not.toContain(secret);
});

test("rules with duplicate ids or out-of-range thresholds are rejected", async () => {
	const dir = tempDir("gatewai-alerts-");
	const bad = [
		{ rules: [rule, rule] },
		{ rules: [{ ...rule, unexpected: true }] },
		{ rules: [{ ...exhaustion, leadMinutes: 0 }] },
		{ rules: [{ ...unused, cycles: 1 }] },
		{ rules: [{ ...unused, cycles: 5 }] },
		{ rules: [{ ...unused, minUnusedPercent: 101 }] },
		{ rules: [{ ...rule, remainingBelow: 101 }] },
		{ rules: [{ id: "s", kind: "stalled", minutes: 0 }] },
		{ rules: [{ id: "f", kind: "failures", minutes: 15, rateAbove: 0 }] },
	];
	for (const [i, file] of bad.entries()) {
		writeFileSync(join(dir, `${i}.json`), JSON.stringify(file));
		const rules = await AlertRules.pipe(
			Effect.provide(
				ConfigProvider.layer(
					ConfigProvider.fromUnknown({ GATEWAI_ALERTS_FILE: join(dir, `${i}.json`) }),
				),
			),
			Effect.runPromise,
		);
		expect(rules.rules).toEqual([]);
		expect(rules.error).toBeTruthy();
	}
});

test("a reported storage gap fires once even without pools and resolves on recovery", async () => {
	const { env } = testEnv({ rules: [{ id: "usage-storage", kind: "usage-storage" }] });
	const result = await Effect.gen(function* () {
		yield* writeCollectorState({ usage_storage_error: 1 });
		const first = yield* runAlerts(null, "2026-09-16T00:00:00Z");
		const repeated = yield* runAlerts(null, "2026-09-16T00:01:00Z");
		yield* writeCollectorState({ usage_storage_error: null, last_pop_at: "2026-09-16T00:16:00Z" });
		const recovered = yield* runAlerts(null, "2026-09-16T00:16:00Z");
		return [first.fired, repeated.fired, recovered.cleared];
	}).pipe(Effect.provide(env), Effect.runPromise);
	expect(result).toEqual([1, 0, 1]);
});

test("a gateway outage still evaluates the stalled rule and leaves credential subjects alone", async () => {
	const { env } = testEnv({ rules: [rule, { id: "stalled", kind: "stalled", minutes: 15 }] });
	const result = await Effect.gen(function* () {
		yield* writeCollectorState({
			last_pop_at: "2026-09-16T00:00:00Z",
			started_at: "2026-09-15T00:00:00Z",
		});
		yield* runAlerts(
			{ observedAt: "x", credentials: [withWeekly(codex, 95)] },
			"2026-09-16T00:01:00Z",
		);
		const outage = yield* runAlerts(null, "2026-09-16T00:30:00Z");
		expect((yield* alertsView(1, null)).rules[0]?.firing[0]?.detail).toBe(
			`last known: weekly remaining 5% on ${codex.label}`,
		);
		const states = yield* readStates;
		return { outage, states };
	}).pipe(Effect.provide(env), Effect.runPromise);
	expect(result.outage.fired).toBe(1);
	expect(result.states[0]).toMatchObject({
		reading: { _tag: "Pending" },
		detail: `weekly remaining 5% on ${codex.label}`,
	});
	expect(result.states.map((s) => [s.rule_id, s.firing])).toEqual([
		[rule.id, true],
		["stalled", true],
	]);
});

test("a failure-rate rule reads the ledger window, needs enough requests to fire, and clears only under the margin", async () => {
	const { env } = testEnv({
		rules: [{ id: "failure-rate", kind: "failures", minutes: 15, rateAbove: 20, minRequests: 4 }],
	});
	const template = usageRecords[0];
	if (!template) throw new Error("fixture missing record");
	const request = (id: string, minute: number, failed: boolean) =>
		toRow(
			{
				...template,
				request_id: id,
				timestamp: `2026-09-16T00:${String(minute).padStart(2, "0")}:00.000Z`,
				auth_index: codex.authIndex,
				failed,
				...(failed && {
					fail: { status_code: 400, body: "Function 'collaboration.wait_agent' is reserved" },
				}),
			},
			"2026-09-16T00:00:00.000Z",
		);
	const result = await Effect.gen(function* () {
		const run = (now: string) => runAlerts({ observedAt: now, credentials: [codex] }, now);
		yield* writeCollectorState({ last_pop_at: "2026-09-16T00:00:00Z" });
		const insert = (rows: Array<ReturnType<typeof request>>) =>
			insertRequests(rows, ClientLabels.empty());
		yield* insert([
			request("1", 1, true),
			request("2", 2, true),
			request("3", 3, false),
			request("late", 30, true),
		]);
		const few = yield* run("2026-09-16T00:05:00Z");
		yield* insert([request("4", 4, false)]);
		const fired = yield* run("2026-09-16T00:06:00Z");
		const stored = (yield* readStates).find((s) => s.rule_id === "failure-rate");
		const detail = stored?.detail;
		const reading = stored?.reading;
		const thinned = yield* run("2026-09-16T00:16:30Z");
		yield* insert(Array.from({ length: 7 }, (_, i) => request(`ok-${i}`, 5, false)));
		const held = yield* run("2026-09-16T00:07:00Z");
		const cleared = yield* run("2026-09-16T00:17:30Z");
		return { few, fired, detail, reading, thinned, held, cleared };
	}).pipe(Effect.provide(env), Effect.runPromise);
	expect([result.few, result.fired, result.thinned, result.held, result.cleared]).toEqual([
		{ fired: 0, cleared: 0 },
		{ fired: 1, cleared: 0 },
		{ fired: 0, cleared: 0 },
		{ fired: 0, cleared: 0 },
		{ fired: 0, cleared: 1 },
	]);
	expect(result.reading).toEqual({ _tag: "Requests", requests: 4, failed: 2 });
	expect(result.detail).toBe(
		`2 of 4 failed in 15m on ${codex.label} · 400 Function 'collaboration.wait_agent' is reserved`,
	);
});

test("a failure-rate rule under the margin clears once the window has no failures", () => {
	const lowRule = { id: "any-failure", kind: "failures" as const, minutes: 15, rateAbove: 1 };
	const at = (requests: number, failed: number) =>
		evaluate(
			[lowRule],
			{
				credentials: [codex],
				failures: new Map([
					[15, new Map([[codex.authIndex, { requests, failed, status: null, reason: null }]])],
				]),
				lastPopAt: null,
				startedAt: null,
				now: "2026-09-16T00:00:00Z",
			},
			() => true,
		)[0]?.firing;
	expect(at(100, 1)).toBe(true);
	expect(at(100, 0)).toBe(false);
	expect(at(0, 0)).toBe(false);
});

test("a firing quota alert holds while its window is missing and resolves as removed only when the credential goes", async () => {
	const { env, messages, heartbeats } = testEnv({
		rules: [{ ...rule, heartbeat: "https://hb.test/abc" }],
		telegram: true,
	});
	const withoutWeekly: Credential = {
		...codex,
		quota: { ...codex.quota, windows: codex.quota.windows.filter((w) => w.label !== "weekly") },
	};
	const result = await Effect.gen(function* () {
		yield* runAlerts(
			{ observedAt: "x", credentials: [withWeekly(codex, 95)] },
			"2026-09-16T00:00:00Z",
		);
		const missing = yield* runAlerts(
			{ observedAt: "x", credentials: [withoutWeekly] },
			"2026-09-16T00:01:00Z",
		);
		const held = yield* readStates;
		const gone = yield* runAlerts({ observedAt: "x", credentials: [] }, "2026-09-16T00:02:00Z");
		yield* runAlerts({ observedAt: "x", credentials: [] }, "2026-09-16T00:03:00Z");
		return { missing, held, gone };
	}).pipe(Effect.provide(env), Effect.runPromise);
	expect(result.missing).toEqual({ fired: 0, cleared: 0 });
	expect(result.held.map((s) => [s.rule_id, s.firing])).toEqual([[rule.id, true]]);
	expect(result.held[0]?.detail).toBe(`weekly remaining 5% on ${codex.label}`);
	expect(result.gone).toEqual({ fired: 0, cleared: 1 });
	expect(heartbeats().map((post) => post.url)).toEqual([
		"https://hb.test/abc/fail",
		"https://hb.test/abc/fail",
		"https://hb.test/abc",
	]);
	expect(messages().map((post) => JSON.parse(post.body).text as string)[1]).toContain(
		"account removed",
	);
});

const exhaustion = {
	id: "soon",
	kind: "exhaustion",
	window: "weekly",
	leadMinutes: 180,
	enabled: true,
} as const;
const unused = {
	id: "unused",
	kind: "unused",
	window: "weekly",
	minUnusedPercent: 50,
	cycles: 2,
	enabled: true,
} as const;

const hour = (h: number) => new Date(Date.UTC(2026, 8, 1) + h * 3_600_000).toISOString();
const reading = (h: number, usedPercent: number, reset = 24): Credential => ({
	...codex,
	quota: {
		...codex.quota,
		observedAt: hour(h),
		windows: [{ label: "weekly", usedPercent, resetsAt: hour(reset), status: "allowed" }],
	},
});

test("incomplete external reads preserve incidents until a complete inventory confirms removal", async () => {
	const dir = tempDir("gatewai-external-");
	const file = join(dir, "external.json");
	const heartbeat = "https://hb.test/external";
	const { env, posts } = testEnv({
		rules: [
			{ ...rule, heartbeat },
			{ ...rule, id: "extra", scope: "credential:extra", heartbeat: "https://hb.test/extra" },
			{ id: "all", kind: "unhealthy", heartbeat: "https://hb.test/all" },
			{
				id: "local",
				kind: "unhealthy",
				scope: `credential:${codex.name}`,
				heartbeat: "https://hb.test/local",
			},
		],
	});
	const now = hour(1);
	const local = reading(1, 10);
	const run = (path = dir) =>
		runAlerts(
			withExternalCredentials(
				{ observedAt: now, credentials: [local] },
				readExternalCredentials(path, Date.parse(now)),
			),
			now,
		);
	await Effect.gen(function* () {
		writeFileSync(
			file,
			JSON.stringify({
				observedAt: now,
				credentials: [
					{
						...local,
						name: "extra",
						label: "extra",
						authIndex: "extra",
						windows: reading(1, 95).quota.windows,
					},
				],
			}),
		);
		expect((yield* run()).fired).toBe(2);
		for (const bad of ["{", "{}", JSON.stringify({ observedAt: "bad", credentials: [] }), null]) {
			if (bad !== null) writeFileSync(file, bad);
			posts.length = 0;
			expect((yield* run(bad === null ? join(dir, "absent") : dir)).cleared).toBe(0);
			expect(posts.map((p) => p.url)).toEqual([
				`${heartbeat}/fail`,
				"https://hb.test/extra/fail",
				"https://hb.test/local",
			]);
			expect((yield* listIncidents(1, 10)).rows[0]?.ended_at).toBeNull();
		}
		unlinkSync(file);
		expect((yield* run()).cleared).toBe(2);
		expect(posts.map((p) => p.url)).toContain(heartbeat);
	}).pipe(Effect.provide(env), Effect.runPromise);
});

test("missing Claude grants hold expiry until a fresh grant list confirms none remain", async () => {
	const heartbeat = "https://hb.test/reset";
	const { env, posts } = testEnv({
		rules: [{ id: "expiry", kind: "reset-expiry", leadMinutes: 60, heartbeat }],
	});
	const account = { ...reading(1, 10), provider: "claude" };
	const run = (value?: ClaudeUsage, observedAt = hour(1)) =>
		runAlerts(
			withClaudeUsage(
				{ observedAt: hour(1), credentials: [account] },
				new Map([[account.authIndex, value && { value, observedAt }]]),
			),
			hour(1),
		);
	const grants = (entries: unknown[]) => ({ cedar_ember: { eligible: true, grants: entries } });
	await Effect.gen(function* () {
		yield* run();
		expect(posts).toHaveLength(0);
		expect(
			(yield* run(grants([{ resets_total: 1, resets_left: 1, ends_at: hour(2) }]))).fired,
		).toBe(1);
		for (const value of [undefined, {}, grants([{}]), { cedar_ember: { eligible: true } }]) {
			expect((yield* run(value)).cleared).toBe(0);
		}
		expect((yield* run(grants([]), hour(0))).cleared).toBe(0);
		expect(posts.every((p) => p.url.endsWith("/fail"))).toBe(true);
		expect((yield* run(grants([]))).cleared).toBe(1);
		expect(posts.at(-1)?.url).toBe(heartbeat);
		posts.length = 0;
		yield* run({ cedar_ember: { eligible: false } });
		expect(posts.map((p) => p.url)).toEqual([heartbeat]);
		posts.length = 0;
		const managed = withClaudeUsage(
			{ observedAt: hour(1), credentials: [account] },
			new Map([[account.authIndex, { value: grants([]), observedAt: hour(1) }]]),
		);
		yield* runAlerts(
			withExternalCredentials(managed, {
				complete: true,
				credentials: [{ ...account, authIndex: "extra", name: "extra", label: "extra" }],
			}),
			hour(1),
		);
		expect(posts).toHaveLength(0);
	}).pipe(Effect.provide(env), Effect.runPromise);
});

test("stale cached quota cannot fire, recover or report healthy", async () => {
	const heartbeat = "https://hb.test/remaining";
	const { env, posts } = testEnv({ rules: [{ ...rule, heartbeat }] });
	const run = (h: number, used: number) =>
		runAlerts({ observedAt: hour(1), credentials: [reading(h, used)] }, hour(1));
	await Effect.gen(function* () {
		expect((yield* run(0, 95)).fired).toBe(0);
		yield* run(2, 10);
		expect(posts).toHaveLength(0);
		expect((yield* run(1, 95)).fired).toBe(1);
		expect((yield* run(0, 10)).cleared).toBe(0);
		expect(posts.at(-1)?.url).toBe(`${heartbeat}/fail`);
		expect((yield* run(1, 10)).cleared).toBe(1);
	}).pipe(Effect.provide(env), Effect.runPromise);
});

test("a fresh header for another window cannot refresh cached weekly quota", () => {
	const [account] = poolsOf(
		Schema.decodeUnknownSync(AuthFiles)({
			files: [
				{
					...authFiles.files.find((file) => file.name === codex.name),
					quota: {
						observed_at: hour(0),
						signals: {
							"X-Codex-Primary-Used-Percent": "98",
							"X-Codex-Primary-Window-Minutes": "10080",
						},
					},
					model_quotas: {
						other: {
							observed_at: hour(1),
							signals: {
								"X-Codex-Primary-Used-Percent": "20",
								"X-Codex-Primary-Window-Minutes": "300",
							},
						},
					},
				},
			],
		}),
	).credentials;
	const results = evaluate(
		[rule, { ...rule, id: "session", window: "5-hour" }],
		{
			credentials: [account],
			now: hour(1),
			lastPopAt: null,
			startedAt: null,
		},
		() => false,
	);
	expect(results.map((r) => r.condition.reading._tag)).toEqual(["Pending", "Remaining"]);
});

test("failed collection cannot certify healthy storage even when another error is newer", async () => {
	const heartbeat = "https://hb.test/storage";
	const { env, posts } = testEnv({ rules: [{ id: "storage", kind: "usage-storage", heartbeat }] });
	await Effect.gen(function* () {
		yield* runAlerts(null, hour(1));
		yield* writeCollectorState({ last_pop_at: hour(0) });
		yield* runAlerts(null, hour(1));
		yield* writeCollectorState({ last_pop_at: hour(1), usage_blocked: 1 });
		yield* runAlerts(null, hour(1));
		yield* writeCollectorState({
			usage_blocked: null,
			"error:pop": "failed",
			"error:snapshot": "failed",
			"error_at:snapshot": hour(1),
		});
		yield* runAlerts(null, hour(1));
		expect(posts).toHaveLength(0);
		yield* writeCollectorState({ usage_storage_error: 1 });
		expect((yield* runAlerts(null, hour(1))).fired).toBe(1);
		yield* writeCollectorState({ usage_storage_error: null, last_pop_at: hour(1) });
		expect((yield* runAlerts(null, hour(1))).cleared).toBe(0);
		expect(posts.at(-1)?.url).toBe(`${heartbeat}/fail`);
		yield* writeCollectorState({ "error:pop": null });
		expect((yield* runAlerts(null, hour(1))).cleared).toBe(1);
		expect(posts.at(-1)?.url).toBe(heartbeat);
		posts.length = 0;
		yield* writeCollectorState({ last_pop_at: new Date(Date.parse(hour(1)) + 1).toISOString() });
		yield* runAlerts(null, hour(1));
		expect(posts.map((p) => p.url)).toEqual([heartbeat]);
	}).pipe(Effect.provide(env), Effect.runPromise);
});

test("oversized failure windows leave valid rules running", async () => {
	const { env } = testEnv({
		rules: [{ id: "huge", kind: "failures", minutes: 1e12, rateAbove: 10 }, rule],
	});
	await Effect.gen(function* () {
		expect(
			(yield* runAlerts({ observedAt: hour(1), credentials: [reading(1, 95)] }, hour(1))).fired,
		).toBe(1);
		expect((yield* AlertRules).error).toContain("positions 1");
	}).pipe(Effect.provide(env), Effect.runPromise);
});

test("a forecast needs fresh confident evidence within the lead time and strictly before reset", () => {
	const forecast = {
		label: "weekly",
		observedAt: hour(8),
		etaAt: hour(10),
		resetsAt: hour(11),
		confidence: "ok" as const,
	};
	const at = (
		etaAt: string | null,
		before = false,
		confidence: "ok" | "low" = "ok",
		observedAt = hour(8),
	) =>
		evaluate(
			[exhaustion],
			{
				now: hour(8),
				credentials: [reading(8, 80, 11)],
				startedAt: null,
				lastPopAt: null,
				analysis: new Map([
					[codex.name, { forecasts: [{ ...forecast, etaAt, confidence, observedAt }], cycles: [] }],
				]),
			},
			() => before,
		)[0]?.firing;
	expect(at(hour(10))).toBe(true);
	expect(at(hour(11))).toBe(false);
	expect(at(hour(12))).toBe(false);
	expect(at(hour(10), false, "low")).toBe(false);
	expect(at(hour(10), false, "ok", hour(7))).toBe(false);
	expect(at(null, true, "low")).toBe(true);
	expect(at(null, true, "ok", hour(7))).toBe(true);
	expect(at(null, true)).toBe(false);
});

test("unused quota needs adjacent complete cycles for this window; a gap cannot resolve it", () => {
	const cycle = (end: number, usedPercent: number, complete = true, label = "weekly") => ({
		from: hour(end - 168),
		to: hour(end),
		usedPercent,
		complete,
		label,
	});
	const at = (cycles: ReadonlyArray<ReturnType<typeof cycle>>, before = false) =>
		evaluate(
			[unused],
			{
				now: hour(8),
				credentials: [reading(8, 5, 168)],
				startedAt: null,
				lastPopAt: null,
				analysis: new Map([[codex.name, { forecasts: [], cycles }]]),
			},
			() => before,
		)[0]?.firing;
	const prior = cycle(-168, 42);
	const last = cycle(0, 50);
	expect(at([prior, last, cycle(168, 5, false)])).toBe(true);
	expect(at([last, cycle(-168, 10, true, "other")])).toBe(false);
	expect(at([cycle(-336, 10), last])).toBe(false);
	expect(at([prior, cycle(0, 0, false)])).toBe(false);
	expect(at([prior, cycle(0, 0, false)], true)).toBe(true);
	expect(at([prior, cycle(0, 51)], true)).toBe(false);
});

test("forecast and low balance share one message across restart, lost readings and confirmed reset", async () => {
	const { env, messages } = testEnv({
		rules: [exhaustion, rule],
		telegram: true,
		persistent: true,
	});
	const run = (h: number, credential: Credential) =>
		runAlerts({ observedAt: hour(h), credentials: [credential] }, hour(h));
	await Effect.gen(function* () {
		for (let h = 0; h <= 8; h += 0.5) yield* recordQuotaSnapshot(reading(h, h * 10), hour(h));
		yield* run(8, reading(8, 80));
	}).pipe(Effect.provide(env), Effect.runPromise);
	expect(messages()).toHaveLength(1);
	expect(messages()[0]?.body).toContain("exhaustion likely");
	expect(messages()[0]?.body).toContain(
		`/ledger?credential=${encodeURIComponent(codex.name)}&amp;preset=7d`,
	);
	const incidents = await Effect.gen(function* () {
		yield* run(8, reading(8, 80));
		yield* recordQuotaSnapshot(reading(8.5, 85), hour(8.5));
		yield* recordQuotaSnapshot(reading(9, 95), hour(9));
		yield* run(9, reading(9, 95));
		yield* run(10, { ...codex, quota: { ...codex.quota, windows: [] } });
		yield* run(25, reading(9, 95));
		expect((yield* readStates).filter((s) => s.firing)).toHaveLength(2);
		yield* run(25, reading(25, 1, 192));
		yield* run(26, reading(26, 2, 192));
		return yield* listIncidents(1, 10);
	}).pipe(Effect.provide(env), Effect.runPromise);
	expect(messages()).toHaveLength(2);
	expect(messages()[1]?.body).toContain("the window reset");
	expect(incidents.rows.map((row) => row.ended_at)).toEqual([hour(25), hour(25)]);
});

test("confirmed exhaustion completes a pending warning and resolves only on a fresh reset", async () => {
	const { env, messages } = testEnv({ rules: [{ ...exhaustion, forMinutes: 15 }], telegram: true });
	await Effect.gen(function* () {
		for (let h = 0; h <= 8; h += 0.5) yield* recordQuotaSnapshot(reading(h, h * 10), hour(h));
		const poll = (h: number, account: Credential) =>
			runAlerts({ observedAt: hour(h), credentials: [account] }, hour(h));
		yield* poll(8, reading(8, 80));
		expect(messages()).toHaveLength(0);
		const drained = reading(8.25, 100);
		yield* recordQuotaSnapshot(drained, hour(8.25));
		yield* poll(8.25, drained);
		yield* poll(8.5, reading(8.5, 100, 24 + 5 / 3600));
		yield* poll(9, drained);
		expect(messages()).toHaveLength(1);
		expect(messages()[0]?.body).toContain("weekly exhausted");
		yield* poll(25, reading(25, 0, 192));
	}).pipe(Effect.provide(env), Effect.runPromise);
	expect(messages()).toHaveLength(2);
	expect(messages()[1]?.body).toContain("the window reset");
});

test("smart rules stay off until explicitly enabled", async () => {
	const { env } = testEnv({
		rules: [rule, { ...exhaustion, enabled: undefined }, { ...unused, enabled: false }],
	});
	expect(await AlertRules.pipe(Effect.provide(env), Effect.runPromise)).toEqual({
		rules: [rule],
		error: null,
	});
});

test("a slowing drain closes one forecast incident after the ETA leaves the lead time", async () => {
	const { env, messages } = testEnv({ rules: [exhaustion], telegram: true });
	const history = await Effect.gen(function* () {
		for (let h = 0; h <= 11; h += 0.5) {
			const credential = reading(h, Math.min(95, 80 + h * 2));
			yield* recordQuotaSnapshot(credential, hour(h));
			yield* runAlerts({ observedAt: hour(h), credentials: [credential] }, hour(h));
		}
		return yield* listIncidents(1, 10);
	}).pipe(Effect.provide(env), Effect.runPromise);
	expect(history.total).toBe(1);
	expect(history.rows[0]?.ended_at).toEqual(hour(9.5));
	expect(messages()).toHaveLength(2);
	expect(messages()[1]?.body).toContain("recovered after");
});

test("a missing reading holds both smart incidents until a successful inventory confirms removal", async () => {
	const { env, messages } = testEnv({ rules: [exhaustion, unused], telegram: true });
	await Effect.gen(function* () {
		for (let h = -336; h < 0; h += 0.5) {
			yield* recordQuotaSnapshot(reading(h, 10, h < -168 ? -168 : 0), hour(h));
		}
		const drained = reading(0, 100, 168);
		yield* recordQuotaSnapshot(drained, hour(0));
		yield* runAlerts({ observedAt: hour(0), credentials: [drained] }, hour(0));
		yield* runAlerts(
			{ observedAt: hour(1), credentials: [{ ...codex, quota: { ...codex.quota, windows: [] } }] },
			hour(1),
		);
		yield* runAlerts(null, hour(2));
		expect((yield* readStates).filter((s) => s.firing)).toHaveLength(2);
		for (const h of [3, 4]) yield* runAlerts({ observedAt: hour(h), credentials: [] }, hour(h));
		expect((yield* listIncidents(1, 10)).rows.map((r) => r.ended_at)).toEqual([hour(3), hour(3)]);
	}).pipe(Effect.provide(env), Effect.runPromise);
	expect(messages().filter((m) => m.body.includes("account removed"))).toHaveLength(2);
});

test("a fresh early reset closes the forecast even before a new estimate is available", async () => {
	const { env, messages } = testEnv({ rules: [exhaustion], telegram: true });
	await Effect.gen(function* () {
		for (let h = 0; h <= 8; h += 0.5) yield* recordQuotaSnapshot(reading(h, h * 10), hour(h));
		yield* runAlerts({ observedAt: hour(8), credentials: [reading(8, 80)] }, hour(8));
		yield* runAlerts(
			{
				observedAt: hour(8.25),
				credentials: [{ ...codex, quota: { ...codex.quota, windows: [] } }],
			},
			hour(8.25),
		);
		expect((yield* readStates)[0]).toMatchObject({ firing: true, resets_at: hour(24) });
		yield* runAlerts(null, hour(8.5));
		expect((yield* readStates)[0]).toMatchObject({ firing: true, resets_at: hour(24) });
		const reset = reading(9, 0, 177);
		yield* recordQuotaSnapshot(reset, hour(9));
		yield* runAlerts({ observedAt: hour(9), credentials: [reset] }, hour(9));
		yield* runAlerts({ observedAt: hour(9), credentials: [reset] }, hour(9));
	}).pipe(Effect.provide(env), Effect.runPromise);
	expect(messages()).toHaveLength(2);
	expect(messages()[1]?.body).toContain("the window reset");
});

test("remaining thresholds notify independently unless exhaustion is active for this account and window", async () => {
	const critical = { ...rule, id: "critical", remainingBelow: 5 };
	for (const extra of [[], [exhaustion], [{ ...exhaustion, scope: "provider:claude" }]]) {
		const { env, messages } = testEnv({ rules: [rule, critical, ...extra], telegram: true });
		await Effect.gen(function* () {
			for (const [h, used] of [92, 98, 80].entries()) {
				yield* runAlerts({ observedAt: hour(h), credentials: [reading(h, used)] }, hour(h));
			}
		}).pipe(Effect.provide(env), Effect.runPromise);
		expect(messages().map((post) => JSON.parse(post.body).text)).toEqual([
			expect.stringContaining("below 10%"),
			expect.stringContaining("below 5%"),
			expect.stringContaining("below 10%"),
			expect.stringContaining("below 5%"),
		]);
	}
});

test("delivery warnings identify the rule and status without exposing endpoints or accounts", async () => {
	const { env, posts } = testEnv({
		rules: [{ ...rule, heartbeat: "https://hb.test/private-token" }],
		telegram: true,
		status: () => 503,
	});
	const logs: unknown[] = [];
	const logger = Logger.make(({ message }) => logs.push(message));
	const now = "2026-09-16T00:00:00Z";
	await runAlerts({ observedAt: now, credentials: [withWeekly(codex, 92)] }, now).pipe(
		Effect.provide(env),
		Effect.provide(Logger.layer([logger])),
		Effect.runPromise,
	);
	expect(posts).toHaveLength(2);
	expect(logs).toEqual([
		["alerts: heartbeat delivery failed", rule.id, "HTTP 503"],
		["alerts: telegram delivery failed", rule.id, "HTTP 503"],
	]);
});

test("a message is sent again after a rate limit or a failed connection, and only then", async () => {
	for (const [status, attempts] of [
		[429, 2],
		["unreachable", 2],
		[503, 1],
	] as const) {
		let sends = 0;
		const { env, messages } = testEnv({
			rules: [rule],
			telegram: true,
			status: () => (sends++ === 0 ? status : 200),
		});
		const now = "2026-09-16T00:00:00Z";
		await Effect.gen(function* () {
			const pass = yield* Effect.forkChild(
				runAlerts({ observedAt: now, credentials: [withWeekly(codex, 92)] }, now),
			);
			yield* TestClock.adjust("30 seconds");
			yield* Fiber.join(pass);
		}).pipe(Effect.provide(Layer.mergeAll(env, TestClock.layer())), Effect.runPromise);
		expect(messages()).toHaveLength(attempts);
	}
});
