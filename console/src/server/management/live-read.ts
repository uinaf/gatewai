import { Predicate, Schema } from "effect";

export const SUCCESS_TTL_MS = 5 * 60 * 1000;
export const BACKOFF_BASE_MS = 60 * 1000;
export const BACKOFF_CAP_MS = 30 * 60 * 1000;

type LiveEvent = "ok" | "limited" | "miss";

export interface Observation<A> {
	readonly value: A;
	readonly observedAt: string;
}

export interface LiveSlot<A> {
	readonly value: A | undefined;
	readonly until: number;
	readonly strikes: number;
	readonly event: LiveEvent;
	readonly at: number;
}

export const UsageRead = Schema.Struct({
	read: Schema.String,
	authIndex: Schema.String,
	outcome: Schema.Literals(["ok", "limited", "miss"]),
	at: Schema.String,
	nextAt: Schema.String,
	strikes: Schema.Number,
});
export type UsageRead = typeof UsageRead.Type;

const backoffMs = (strikes: number): number => {
	const n = Math.max(1, Math.min(8, Math.trunc(strikes)));
	return Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** (n - 1));
};

export const isFresh = <A>(slot: LiveSlot<A> | undefined, now: number): slot is LiveSlot<A> =>
	slot !== undefined && now < slot.until;

export const retryAfterMs = (raw: string | undefined, now: number): number | undefined => {
	if (!raw) return undefined;
	const trimmed = raw.trim();
	if (trimmed === "") return undefined;
	const seconds = Number(trimmed);
	if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
	const at = Date.parse(trimmed);
	return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
};

export const headerValue = (header: unknown, name: string): string | undefined => {
	if (!Predicate.isObject(header)) return undefined;
	const want = name.toLowerCase();
	for (const [key, value] of Object.entries(header)) {
		if (key.toLowerCase() !== want) continue;
		if (typeof value === "string") return value;
		if (Array.isArray(value) && typeof value[0] === "string") return value[0];
		return undefined;
	}
	return undefined;
};

export const remember = <A>(
	now: number,
	prev: LiveSlot<A> | undefined,
	event: LiveEvent,
	value: A | undefined,
	retryAfter?: number,
	ttl: number = SUCCESS_TTL_MS,
): LiveSlot<A> => {
	if (event === "ok") {
		return { value, until: now + ttl, strikes: 0, event, at: now };
	}
	const strikes = Math.min((prev?.strikes ?? 0) + 1, 8);
	const fromHeader =
		event === "limited" && retryAfter !== undefined && retryAfter > 0 ? retryAfter : undefined;
	return {
		value: prev?.value ?? value,
		until: now + Math.min(BACKOFF_CAP_MS, fromHeader ?? backoffMs(strikes)),
		strikes,
		event,
		at: now,
	};
};
