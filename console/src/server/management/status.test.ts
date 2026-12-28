import { expect, test } from "vite-plus/test";

import { classifyStatus, failureReason } from "#/server/management/status";

test("auth, overload, and plain lines classify without leaking json", () => {
	expect(
		classifyStatus(
			JSON.stringify({
				type: "error",
				error: { type: "authentication_error", message: "invalid x-api-key" },
			}),
		),
	).toEqual({ kind: "auth", message: "auth failed." });
	expect(classifyStatus('{"type":"overloaded_error","message":"Overloaded"}')).toEqual({
		kind: "overloaded",
		message: "provider overloaded.",
	});
	expect(classifyStatus("token expired")).toEqual({
		kind: "error",
		message: "token expired.",
	});
	expect(classifyStatus("")).toEqual({ kind: "error", message: "gateway reports an error." });
	expect(classifyStatus("{not json")).toEqual({
		kind: "error",
		message: "gateway reports an error.",
	});
});

test("an OAuth error body yields its description, also behind a text prefix", () => {
	const body = JSON.stringify({
		error: "invalid_grant",
		error_description: "Refresh token expired",
		request_id: "req_011CXabc",
	});
	expect(classifyStatus(body)).toEqual({ kind: "error", message: "refresh token expired." });
	expect(classifyStatus(`token refresh failed with status 400: ${body}`)).toEqual({
		kind: "error",
		message: "refresh token expired.",
	});
	expect(classifyStatus('{"error":"invalid_grant"}')).toEqual({
		kind: "error",
		message: "invalid_grant.",
	});
	expect(
		classifyStatus(
			'{"error":"invalid_request","error_description":"Bad token (request id: req_9f2)"}',
		),
	).toEqual({ kind: "error", message: "bad token." });
});

test("an error body nested past any provider shape yields the fallback instead of overflowing", () => {
	const depth = 100_000;
	const body = `${'{"error":'.repeat(depth)}{"message":"deep"}${"}".repeat(depth)}`;
	expect(failureReason(body)).toBe("error body without a message");
	expect(classifyStatus(body)).toEqual({ kind: "error", message: "gateway reports an error." });
});

test("a failure reason never stores a JSON body, only its message or type", () => {
	expect(failureReason(JSON.stringify({ error: { message: " bad\n  tools " } }))).toBe("bad tools");
	expect(failureReason('{"error":{"type":"server_error","secret":"x"}}')).toBe("server_error");
	expect(failureReason('{"error":"invalid_grant","token":"x"}')).toBe("invalid_grant");
	expect(failureReason('{"token":"x"}')).toBe("error body without a message");
	expect(failureReason("upstream closed")).toBe("upstream closed");
	expect(failureReason("")).toBeNull();
});
