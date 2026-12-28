type StatusKind = "limited" | "auth" | "overloaded" | "error";

interface ClassifiedStatus {
	readonly kind: StatusKind;
	readonly message: string;
}

const REQUEST_ID =
	/\s*[([]?\b(?:request[ _-]?id|req[ _-]?id)\b[:=]?\s*["']?[\w-]+["']?[)\]]?|\breq_[\w-]+/gi;

const sentence = (value: string): string => {
	const text = value.replace(REQUEST_ID, "").trim().replace(/\s+/g, " ");
	if (!text) return "gateway reports an error.";
	const lowered = text.charAt(0).toLowerCase() + text.slice(1);
	return /[.!?]$/.test(lowered) ? lowered : `${lowered}.`;
};

const asRecord = (value: unknown): Record<string, unknown> | null =>
	typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;

const textOf = (value: unknown): string | null =>
	typeof value === "string" && value.trim() ? value.trim() : null;

const MAX_ERROR_DEPTH = 4;

const unwrap = (value: unknown, depth = 0): { type: string | null; message: string | null } => {
	const record = asRecord(value);
	if (!record) return { type: null, message: null };
	const nested =
		depth < MAX_ERROR_DEPTH ? unwrap(record.error, depth + 1) : { type: null, message: null };
	return {
		type: nested.type ?? textOf(record.type) ?? textOf(record.error),
		message: nested.message ?? textOf(record.message) ?? textOf(record.error_description),
	};
};

const parse = (raw: string): unknown => {
	try {
		return JSON.parse(raw);
	} catch {
		return null;
	}
};

const parseEmbedded = (raw: string): unknown => {
	const whole = parse(raw);
	if (whole !== null) return whole;
	const start = raw.indexOf("{");
	const end = raw.lastIndexOf("}");
	return start > 0 && end > start ? parse(raw.slice(start, end + 1)) : null;
};

const isRateLimit = (type: string | null, message: string | null, raw: string): boolean => {
	const hay = `${type ?? ""} ${message ?? ""} ${raw}`.toLowerCase();
	return hay.includes("rate_limit") || hay.includes("rate limited") || /\b429\b/.test(hay);
};

const isAuth = (type: string | null, message: string | null): boolean => {
	const hay = `${type ?? ""} ${message ?? ""}`.toLowerCase();
	return (
		hay.includes("authentication") ||
		hay.includes("permission") ||
		hay.includes("unauthorized") ||
		hay.includes("invalid_api_key") ||
		hay.includes("invalid x-api-key")
	);
};

const isOverloaded = (type: string | null, message: string | null): boolean => {
	const hay = `${type ?? ""} ${message ?? ""}`.toLowerCase();
	return hay.includes("overloaded");
};

const FALLBACK: ClassifiedStatus = { kind: "error", message: "gateway reports an error." };

export const classifyStatus = (raw: string | null | undefined): ClassifiedStatus => {
	const text = raw?.trim() ?? "";
	if (!text) return FALLBACK;
	const parsed = parseEmbedded(text);
	const { type, message } = unwrap(parsed ?? text);
	if (isRateLimit(type, message, text)) return { kind: "limited", message: "rate limited." };
	if (isAuth(type, message)) return { kind: "auth", message: "auth failed." };
	if (isOverloaded(type, message)) return { kind: "overloaded", message: "provider overloaded." };
	const record = asRecord(parsed);
	const reason = message ?? (typeof record?.error === "string" ? textOf(record.error) : null);
	if (reason && !reason.includes("{") && reason.length <= 80) {
		return { kind: "error", message: sentence(reason) };
	}
	if (!parsed && text.length <= 80 && !text.includes("{")) {
		return { kind: "error", message: sentence(text) };
	}
	return FALLBACK;
};

const REASON_LIMIT = 300;

export const failureReason = (raw: string | null | undefined): string | null => {
	const text = raw?.trim() ?? "";
	if (!text) return null;
	const parsed = parse(text);
	const fields = parsed ? unwrap(parsed) : null;
	const record = asRecord(parsed);
	const reason = (
		fields
			? (fields.message ?? fields.type ?? textOf(record?.error) ?? "error body without a message")
			: text
	).replace(/\s+/g, " ");
	return reason.length > REASON_LIMIT ? `${reason.slice(0, REASON_LIMIT - 1)}…` : reason;
};
