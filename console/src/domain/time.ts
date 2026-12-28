const pad = (n: number) => String(n).padStart(2, "0");
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

const utc = (iso: string) => {
	const d = new Date(iso);
	return Number.isNaN(d.getTime())
		? null
		: {
				weekday: DAYS[d.getUTCDay()],
				date: `${pad(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]}`,
				year: d.getUTCFullYear(),
				clock: `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`,
			};
};

export const stamp = (iso: string | null): string => {
	const t = iso ? utc(iso) : null;
	return t ? `${t.weekday} ${t.date} ${t.clock}z` : "never";
};

export const day = (iso: string): string => {
	const t = utc(iso);
	return t ? `${t.date} ${t.year}` : "";
};

export const dayMonth = (iso: string): string => utc(iso)?.date ?? "";

export const clock = (iso: string): string => utc(iso)?.clock ?? "";

export const dateTime = (iso: string): string => {
	const t = utc(iso);
	return t ? `${t.date} ${t.clock}` : "";
};

export const dayTick = (iso: string): string => {
	const t = utc(iso);
	return t ? `${t.weekday} ${t.date.slice(0, 2)}` : "";
};

export const span = (fromIso: string, toIso: string): string => {
	const minutes = Math.max(0, Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 60_000));
	const hours = Math.floor(minutes / 60);
	const days = Math.floor(hours / 24);
	if (days > 0) return `${days}d ${pad(hours % 24)}h`;
	if (hours > 0) return `${hours}h ${pad(minutes % 60)}m`;
	return `${minutes}m`;
};

export const until = (iso: string | null, now: number): string => {
	if (!iso) return "";
	const ms = Date.parse(iso) - now;
	if (!Number.isFinite(ms)) return "";
	if (ms <= 0) return "now";
	const minutes = Math.floor(ms / 60_000);
	const hours = Math.floor(minutes / 60);
	const days = Math.floor(hours / 24);
	if (days > 0) return `${days}d ${hours % 24}h`;
	if (hours > 0) return `${hours}h ${pad(minutes % 60)}m`;
	return `${Math.max(1, minutes)}m`;
};

export const resetsIn = (iso: string | null, now: number): string => {
	const left = until(iso, now);
	return left === "" || left === "now" ? left : `in ${left}`;
};

export const ago = (iso: string | null, now: number): string => {
	if (!iso) return "never";
	const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
	if (!Number.isFinite(seconds)) return "never";
	if (seconds < 60) return `${seconds} s ago`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${pad(seconds % 60)}s ago`;
	return `${Math.floor(minutes / 60)}h ago`;
};
