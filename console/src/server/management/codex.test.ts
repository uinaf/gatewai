import { Schema } from "effect";
import { expect, test } from "vite-plus/test";

import { CodexUsage, withCodexUsage } from "#/server/management/codex";
import { credentialOf } from "#/server/management/credential";
import fixture from "#/server/management/fixtures/auth-files.json";
import { AuthFiles } from "#/server/management/schema";

const codex = Schema.decodeUnknownSync(AuthFiles)(fixture).files.find(
	(file) => file.provider === "codex",
);
if (!codex) throw new Error("fixture missing codex");
const credential = credentialOf(codex);

const bankedResets = (credits: unknown) =>
	withCodexUsage(
		{ observedAt: null, credentials: [credential] },
		new Map([
			[
				credential.authIndex,
				{
					value: Schema.decodeUnknownSync(CodexUsage)({
						rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 18_000 } },
						rate_limit_reset_credits: credits,
					}),
					observedAt: "2026-09-26T12:00:00.000Z",
				},
			],
		]),
	).credentials[0]?.quota.bankedResets;

test("codex banked resets come from the usage reply's available count", () => {
	expect(bankedResets({ available_count: 2 })).toEqual({ available: 2, expiresAt: null });
	expect(bankedResets({ available_count: 0 })).toBeNull();
	expect(bankedResets(null)).toBeNull();
});

test("codex banked resets survive a usage reply without quota windows", () => {
	const quota = withCodexUsage(
		{ observedAt: null, credentials: [credential] },
		new Map([
			[
				credential.authIndex,
				{
					value: Schema.decodeUnknownSync(CodexUsage)({
						rate_limit: null,
						rate_limit_reset_credits: { available_count: 1 },
					}),
					observedAt: "2026-09-26T12:00:00.000Z",
				},
			],
		]),
	).credentials[0]?.quota;
	expect(quota?.bankedResets).toEqual({ available: 1, expiresAt: null });
	expect(quota?.windows).toEqual(credential.quota.windows);
});

test("codex credits come from the usage reply when the credential has served no traffic", () => {
	const idle = { ...credential, quota: { ...credential.quota, credits: null } };
	const read = (credits: unknown) =>
		withCodexUsage(
			{ observedAt: null, credentials: [idle] },
			new Map([
				[
					idle.authIndex,
					{
						value: Schema.decodeUnknownSync(CodexUsage)({
							rate_limit: { primary_window: { used_percent: 1, limit_window_seconds: 604_800 } },
							credits,
						}),
						observedAt: "2026-10-03T08:00:00.000Z",
					},
				],
			]),
		).credentials[0]?.quota.credits;
	expect(read({ has_credits: true, unlimited: false, balance: "60145.9457405000" })).toEqual({
		balance: 60145.9457405,
		unlimited: false,
	});
	expect(read(null)).toBeNull();
});
