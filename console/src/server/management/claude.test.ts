import { Schema } from "effect";
import { expect, test } from "vite-plus/test";

import { ClaudeUsage, withClaudeUsage } from "#/server/management/claude";
import { credentialOf } from "#/server/management/credential";
import fixture from "#/server/management/fixtures/auth-files.json";
import { AuthFiles } from "#/server/management/schema";

const files = Schema.decodeUnknownSync(AuthFiles)(fixture);

const observedAt = "2026-09-18T09:00:00.000Z";

const read = (name: string, usage: unknown) => {
	const file = files.files.find((file) => file.name === name);
	if (!file) throw new Error(`fixture missing ${name}`);
	const credential = credentialOf(file);
	const next = withClaudeUsage(
		{ observedAt: null, credentials: [credential] },
		new Map([
			[credential.authIndex, { value: Schema.decodeUnknownSync(ClaudeUsage)(usage), observedAt }],
		]),
	);
	return { headers: credential.quota, quota: next.credentials[0]?.quota };
};

test("live usage replaces header windows and prefers the active fable limit", () => {
	const { quota } = read("claude-one@example.com.json", {
		five_hour: { utilization: 12, resets_at: "2026-09-18T14:00:00+00:00" },
		seven_day: { utilization: "40", resets_at: "2026-09-22T08:00:00Z" },
		limits: [
			{
				kind: "weekly_scoped",
				percent: 3,
				is_active: false,
				resets_at: "2026-09-21T00:00:00Z",
				scope: { model: { display_name: "Fable" } },
			},
			{
				kind: "weekly_scoped",
				percent: 88,
				is_active: true,
				resets_at: "2026-09-22T08:00:00Z",
				scope: { model: { display_name: "Fable 5" } },
			},
		],
	});
	expect(quota).toMatchObject({
		observedAt,
		windows: [
			{ label: "5-hour", usedPercent: 12, resetsAt: "2026-09-18T14:00:00.000Z", status: "allowed" },
			{ label: "weekly", usedPercent: 40, resetsAt: "2026-09-22T08:00:00.000Z", status: "allowed" },
			{
				label: "weekly fable",
				usedPercent: 88,
				resetsAt: "2026-09-22T08:00:00.000Z",
				status: "allowed",
			},
		],
	});
});

test("an unreadable live window keeps the header windows", () => {
	const { headers, quota } = read("claude-two@example.com.json", {
		five_hour: { utilization: "n/a" },
	});
	expect(quota?.windows).toEqual(headers.windows);
});

test("the nulls Anthropic sends on extra usage and resets decode, and a zero window still replaces header windows", () => {
	const { quota } = read("claude-dev@example.com.json", {
		five_hour: { utilization: 0, resets_at: null },
		seven_day: { utilization: 62, resets_at: "2026-09-23T06:00:00Z" },
		extra_usage: {
			is_enabled: false,
			monthly_limit: null,
			used_credits: null,
		},
		limits: [
			{
				kind: "weekly_scoped",
				percent: 100,
				is_active: true,
				resets_at: "2026-09-23T06:00:00Z",
				scope: { model: { id: null, display_name: "Fable" }, surface: null },
			},
		],
	});
	expect(quota?.windows).toEqual([
		{ label: "5-hour", usedPercent: 0, resetsAt: null, status: "allowed" },
		{
			label: "weekly",
			usedPercent: 62,
			resetsAt: "2026-09-23T06:00:00.000Z",
			status: "allowed",
		},
		{
			label: "weekly fable",
			usedPercent: 100,
			resetsAt: "2026-09-23T06:00:00.000Z",
			status: "limited",
		},
	]);
	expect(quota?.onDemand).toBeNull();
});

test("a live extra-usage cap does not refresh header windows", () => {
	const { headers, quota } = read("claude-two@example.com.json", {
		five_hour: null,
		seven_day: null,
		extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 125 },
	});
	expect(quota?.windows).toEqual(headers.windows);
	expect(quota?.onDemand).toEqual({ usedCents: 125, capCents: 5000 });
	expect(quota?.observedAt).toBe(headers.observedAt);
});

test("an inactive fable limit is still the fable window, and the cloud session credit is not", () => {
	const { quota } = read("claude-one@example.com.json", {
		seven_day: { utilization: 2, resets_at: "2026-09-24T21:00:00.065839+00:00" },
		iguana_necktie: {
			utilization: 16.959211600000003,
			resets_at: "2026-09-20T07:59:00+00:00",
			limit_dollars: 250,
			used_dollars: 42.398029,
			remaining_dollars: 207.601971,
		},
		limits: [
			{
				kind: "weekly_all",
				percent: 2,
				is_active: true,
				resets_at: "2026-09-24T21:00:00.065839+00:00",
				scope: null,
			},
			{
				kind: "weekly_scoped",
				percent: 0,
				is_active: false,
				resets_at: "2026-09-24T21:00:00+00:00",
				scope: { model: { id: null, display_name: "Fable" }, surface: null },
			},
		],
	});
	expect(quota?.windows).toEqual([
		{ label: "weekly", usedPercent: 2, resetsAt: "2026-09-24T21:00:00.000Z", status: "allowed" },
		{
			label: "weekly fable",
			usedPercent: 0,
			resetsAt: "2026-09-24T21:00:00.000Z",
			status: "allowed",
		},
	]);
});

const cedarEmber = (eligible: boolean, grants: ReadonlyArray<unknown>) => ({
	five_hour: { utilization: 1, resets_at: "2026-09-18T14:00:00Z" },
	cedar_ember: { eligible, ineligible_reason: eligible ? null : "surface", grants },
});

const launchGrant = {
	id: "opus55-launch-promax-20260921",
	resets_total: 1,
	resets_left: 1,
	starts_at: "2026-09-17T16:00:00+00:00",
	ends_at: "2026-10-22T16:00:00+00:00",
};

test("eligible banked resets count what is left and report the soonest expiry", () => {
	const banked = (usage: unknown) => read("claude-one@example.com.json", usage).quota?.bankedResets;
	expect(
		banked(
			cedarEmber(true, [
				launchGrant,
				{
					...launchGrant,
					id: "later",
					resets_total: 2,
					resets_left: 2,
					ends_at: "2026-11-01T00:00:00Z",
				},
				{ ...launchGrant, id: "spent", resets_left: 0 },
				{ ...launchGrant, id: "expired", ends_at: "2026-09-01T00:00:00Z" },
				{ ...launchGrant, id: "pending", starts_at: "2026-09-19T00:00:00Z" },
				{ ...launchGrant, id: "unparseable-start", starts_at: "soon" },
				{ ...launchGrant, id: "empty-start", starts_at: "" },
			]),
		),
	).toEqual({ available: 3, expiresAt: "2026-10-22T16:00:00.000Z" });
	expect(banked(cedarEmber(false, [launchGrant]))).toBeNull();
	expect(banked(cedarEmber(true, []))).toBeNull();
	expect(banked({ five_hour: { utilization: 1 } })).toBeNull();
});

test("a reset further out than the window's period is dropped, not shown as a countdown", () => {
	const { quota } = read("claude-one@example.com.json", {
		five_hour: { utilization: 3, resets_at: "2026-09-18T13:00:00Z" },
		seven_day: { utilization: 40, resets_at: "2026-09-25T08:00:00Z" },
		limits: [
			{
				kind: "weekly_scoped",
				percent: 0,
				resets_at: "2026-11-05T07:59:00Z",
				scope: { model: { display_name: "Fable" } },
			},
		],
	});
	expect(quota?.windows.map((window) => [window.label, window.resetsAt])).toEqual([
		["5-hour", "2026-09-18T13:00:00.000Z"],
		["weekly", "2026-09-25T08:00:00.000Z"],
		["weekly fable", null],
	]);
});
