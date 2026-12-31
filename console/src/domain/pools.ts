import type { Credential } from "#/domain/views";
import { QUOTA_STALE_MS, mainWindow, windowKind } from "#/domain/windows";

type Credential = typeof Credential.Type;

export type PoolWindow = Credential["quota"]["windows"][number];

export const poolLimits = ({ windows, observedAt }: Credential["quota"], now: number) => {
	const session = mainWindow(windows, "session");
	const weekly = mainWindow(windows, "weekly");
	const observed = Date.parse(observedAt ?? "");
	const stale = Number.isFinite(observed)
		? now - observed > QUOTA_STALE_MS
		: windows.length > 0 || observedAt !== null;
	return {
		session,
		weekly,
		stale,
		secondary: windows.filter((w) => w !== session && w !== weekly),
	};
};

export const pastReset = (window: PoolWindow | undefined, now: number) =>
	window?.resetsAt != null && Date.parse(window.resetsAt) <= now;

export const primaryWindow = ({ quota: { windows } }: Credential) =>
	mainWindow(windows, "monthly") ??
	mainWindow(windows, "weekly") ??
	mainWindow(windows, "session") ??
	windows.find((window) => windowKind(window.label) === "monthly") ??
	windows.find((window) => windowKind(window.label) === "weekly") ??
	windows[0] ??
	null;

const EXPIRY_NOTICE_MS = 2 * 86_400_000;

export const bankedExpiry = (banked: Credential["quota"]["bankedResets"], now: number) => {
	const left = Date.parse(banked?.expiresAt ?? "") - now;
	return banked?.available && left > 0 && left <= EXPIRY_NOTICE_MS ? banked.expiresAt : null;
};
