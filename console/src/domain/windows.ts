type WindowKind = "session" | "weekly" | "other";

const SESSION = /^(5-hour|5h|session)( |$)/;
const WEEKLY = /^weekly( |$)/;

export const windowKind = (label: string): WindowKind =>
	SESSION.test(label) ? "session" : WEEKLY.test(label) ? "weekly" : "other";

export const isMainWindow = (label: string) =>
	windowKind(label) !== "other" && !label.includes(" ");

export const mainWindow = <W extends { readonly label: string }>(
	windows: ReadonlyArray<W>,
	kind: Exclude<WindowKind, "other">,
): W | undefined => windows.find((w) => isMainWindow(w.label) && windowKind(w.label) === kind);

export const QUOTA_REFRESH_MS = 15 * 60_000;
export const POOLS_REFETCH_MS = 30_000;
export const QUOTA_STALE_MS = QUOTA_REFRESH_MS + 2 * POOLS_REFETCH_MS;
