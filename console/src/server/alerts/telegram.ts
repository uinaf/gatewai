import { readFileSync } from "node:fs";

import { Config, Effect, Option, Redacted, Schedule } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

import { span } from "#/domain/time";
import { type Rule, trigger } from "#/server/alerts/rules";

const fromFile = (name: string) =>
	Config.String(name).pipe(
		Config.orElse(() =>
			Config.String(`${name}_FILE`).pipe(Config.map((file) => readFileSync(file, "utf8").trim())),
		),
	);

const TelegramSettings = Config.all({
	token: fromFile("GATEWAI_TELEGRAM_BOT_TOKEN").pipe(Config.map((token) => Redacted.make(token))),
	chat: fromFile("GATEWAI_TELEGRAM_CHAT_ID"),
}).pipe(Config.option);

interface Message {
	readonly text: string;
	readonly silent: boolean;
}

export const sendTelegram = (message: Message) =>
	Effect.gen(function* () {
		const settings = yield* TelegramSettings;
		if (Option.isNone(settings)) return false;
		const { token, chat } = settings.value;
		const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
		yield* HttpClientRequest.post(
			`https://api.telegram.org/bot${Redacted.value(token)}/sendMessage`,
		).pipe(
			HttpClientRequest.bodyJsonUnsafe({
				chat_id: chat,
				text: message.text,
				parse_mode: "HTML",
				disable_notification: message.silent,
				link_preview_options: { is_disabled: true },
			}),
			client.execute,
			Effect.scoped,
			Effect.timeout("10 seconds"),
			Effect.retry({
				times: 3,
				schedule: Schedule.spaced("5 seconds"),
				while: (error) =>
					error._tag === "HttpClientError" &&
					(error.reason._tag === "TransportError" || error.response?.status === 429),
			}),
		);
		return true;
	});

type Resolution = "recovered" | "window reset" | "removed";

export interface Notice {
	readonly rule: Rule;
	readonly subject: string;
	readonly what: string;
	readonly detail: string;
	readonly account: { readonly label: string; readonly provider: string } | null;
	readonly credential: string | null;
	readonly resolution?: Resolution | undefined;
	readonly firedAt: string | null;
	readonly resetsAt: string | null;
	readonly reason: string | null;
	readonly consoleUrl: string | null;
	readonly now: string;
}

const RESOLVED: Record<Resolution, string> = {
	recovered: "recovered",
	"window reset": "the window reset",
	removed: "account removed",
};

const escape = (value: string) =>
	value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");

const DETAIL_LIMIT = 500;

const hint = (notice: Notice): string | null => {
	switch (notice.rule.kind) {
		case "unhealthy":
			return notice.what === "rate limited" || notice.what === "disabled"
				? null
				: `Run the ${notice.account?.provider ?? "provider"} login again on the gateway host.`;
		case "failures":
			return notice.reason;
		case "stalled":
			return "Check the collector logs and the proxy's management API.";
		case "reset-expiry":
			return "Check which limit it refills in the provider's usage settings, then use it.";
		case "usage-storage":
			return "Check free space on the gateway volume. Usage records may be missing.";
		default:
			return null;
	}
};

export const compose = (notice: Notice): Message => {
	const { account, credential, resolution, firedAt, now } = notice;
	const base = notice.consoleUrl?.replace(/\/+$/, "");
	const who = account?.label ?? (notice.subject === "collector" ? null : notice.subject);
	const title = [account?.provider, notice.what].filter(Boolean).join(" ");
	const verb =
		notice.rule.kind === "reset-expiry"
			? "expires"
			: notice.rule.kind === "remaining" || notice.rule.kind === "exhaustion"
				? "resets"
				: null;
	const resets =
		verb && notice.resetsAt && Date.parse(notice.resetsAt) > Date.parse(now)
			? `${verb} in ${span(now, notice.resetsAt)}`
			: null;
	const detail = account
		? notice.detail.replace(` on ${account.label}`, "").replace(`${account.label} `, "")
		: notice.detail;
	const url = base
		? credential
			? `${base}/ledger?credential=${encodeURIComponent(credential)}&preset=7d`
			: `${base}/alerts`
		: null;
	const lines = [
		`${resolution ? "✅" : "🔴"} <b>${escape(title)}</b>`,
		who ? escape(who) : null,
		...(resolution
			? [firedAt ? `${RESOLVED[resolution]} after ${span(firedAt, now)}` : RESOLVED[resolution]]
			: [detail, hint(notice)].map((line) => (line ? escape(line.slice(0, DETAIL_LIMIT)) : null))),
		[
			resolution ? null : resets,
			escape(trigger(notice.rule)),
			url ? `<a href="${escape(url)}">open</a>` : null,
		]
			.filter(Boolean)
			.join(" · "),
	];
	return { text: lines.filter(Boolean).join("\n"), silent: resolution !== undefined };
};
