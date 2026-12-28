import type { AuthFile } from "#/server/management/schema";

export type WindowStatus = "allowed" | "limited" | "rejected" | "unknown";

export interface QuotaWindow {
	readonly label: string;
	readonly usedPercent: number;
	readonly resetsAt: string | null;
	readonly status: WindowStatus;
}

interface BankedResets {
	readonly available: number;
	readonly expiresAt: string | null;
}

export interface Quota {
	readonly bankedResetsObservedAt?: string;
	readonly windowObservedAt?: ReadonlyMap<string, string | null> | undefined;
	readonly observedAt: string | null;
	readonly windows: ReadonlyArray<QuotaWindow>;
	readonly credits: { readonly balance: number; readonly unlimited: boolean } | null;
	readonly onDemand: { readonly usedCents: number; readonly capCents: number } | null;
	readonly bankedResets: BankedResets | null;
	readonly plan: string | null;
	readonly overage: "allowed" | "rejected" | null;
}

type Signals = Readonly<Record<string, string>>;

const epochToIso = (value: string | undefined): string | null => {
	const seconds = Number(value);
	return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : null;
};

export const claudeResetAt = (value: string | null | undefined): string | null => {
	if (!value) return null;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? new Date(Math.round(ms / 60_000) * 60_000).toISOString() : null;
};

const finite = (value: string | undefined): number | null => {
	if (value === undefined || value.trim() === "") return null;
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : null;
};

const percent = (value: number): number => Math.min(100, Math.max(0, Math.round(value)));

const statusOf = (value: string | undefined, limitReached?: string): WindowStatus => {
	if (limitReached === "true") return "limited";
	if (value === "allowed" || value === "rejected") return value;
	if (value === "allowed_warning") return "allowed";
	return value === undefined ? "unknown" : "limited";
};

const windowLabel = (minutes: string | undefined): string | null => {
	switch (minutes) {
		case "300":
			return "5-hour";
		case "10080":
			return "weekly";
		default:
			return minutes ? `${minutes}m` : null;
	}
};

const anthropicWindows = (signals: Signals, flagship: string): ReadonlyArray<QuotaWindow> => {
	const spans: ReadonlyArray<readonly [string, string]> = [
		["5h", "5-hour"],
		["7d", "weekly"],
		["7d_oi", `weekly ${flagship}`],
	];
	return spans.flatMap(([span, label]) => {
		const utilization = finite(signals[`Anthropic-Ratelimit-Unified-${span}-Utilization`]);
		if (utilization === null) return [];
		return [
			{
				label,
				usedPercent: percent(utilization * 100),
				resetsAt: claudeResetAt(epochToIso(signals[`Anthropic-Ratelimit-Unified-${span}-Reset`])),
				status: statusOf(signals[`Anthropic-Ratelimit-Unified-${span}-Status`]),
			},
		];
	});
};

const codexStatus = (
	used: number,
	limitReached: string | undefined,
	allowed: string | undefined,
): WindowStatus => {
	if (allowed?.toLowerCase() === "false") return "rejected";
	return limitReached?.toLowerCase() === "true" || used >= 100 ? "limited" : "allowed";
};

const codexWindows = (signals: Signals): ReadonlyArray<QuotaWindow> =>
	(["Primary", "Secondary"] as const).flatMap((tier) => {
		const used = finite(signals[`X-Codex-${tier}-Used-Percent`]);
		const minutes = signals[`X-Codex-${tier}-Window-Minutes`];
		if (used === null || minutes === "0") return [];
		return [
			{
				label: windowLabel(minutes) ?? tier.toLowerCase(),
				usedPercent: percent(used),
				resetsAt: epochToIso(signals[`X-Codex-${tier}-Reset-At`]),
				status: codexStatus(used, signals["X-Codex-Limit-Reached"], signals["X-Codex-Allowed"]),
			},
		];
	});

const flagshipOf = (file: AuthFile): string => {
	const owner = Object.entries(file.model_quotas ?? {}).find(
		([, snapshot]) =>
			finite(snapshot?.signals?.["Anthropic-Ratelimit-Unified-7d_oi-Utilization"]) !== null,
	);
	const match = owner ? /^claude-([a-z]+)/.exec(owner[0]) : null;
	return match?.[1] ?? "fable";
};

const windowsOf = (file: AuthFile, signals: Signals): ReadonlyArray<QuotaWindow> => {
	switch (file.provider) {
		case "claude":
			return anthropicWindows(signals, flagshipOf(file));
		case "codex":
			return codexWindows(signals);
		default:
			return [];
	}
};

const boolean = (value: string | undefined): boolean => value?.toLowerCase() === "true";

export const quotaOf = (file: AuthFile): Quota => {
	const snapshots = [file.quota, ...Object.values(file.model_quotas ?? {})].filter(
		(snapshot) => snapshot?.signals !== undefined,
	);
	const instant = (value: string | undefined) => (value ? Date.parse(value) : Number.NaN);
	const ordered = [...snapshots].sort((a, b) => {
		const left = instant(a?.observed_at);
		const right = instant(b?.observed_at);
		return (Number.isNaN(left) ? -Infinity : left) - (Number.isNaN(right) ? -Infinity : right);
	});
	const windows = new Map<string, QuotaWindow>();
	const windowObservedAt = new Map<string, string | null>();
	let observedAt: string | null = null;
	let credits: Quota["credits"] = null;
	let plan: string | null = null;
	let overage: Quota["overage"] = null;
	for (const snapshot of ordered) {
		const signals = snapshot?.signals ?? {};
		for (const window of windowsOf(file, signals)) {
			windows.set(window.label, window);
			windowObservedAt.set(window.label, snapshot?.observed_at ?? null);
		}
		if (snapshot?.observed_at) observedAt = snapshot.observed_at;
		const balance = finite(signals["X-Codex-Credits-Balance"]);
		if (balance !== null) {
			credits = {
				balance,
				unlimited: boolean(signals["X-Codex-Credits-Unlimited"]),
			};
		}
		plan = signals["X-Codex-Plan-Type"] ?? plan;
		const overageStatus = signals["Anthropic-Ratelimit-Unified-Overage-Status"];
		if (overageStatus === "allowed" || overageStatus === "rejected") overage = overageStatus;
	}
	for (const [label, at] of windowObservedAt) {
		if (at === observedAt) windowObservedAt.delete(label);
	}
	return {
		...(windowObservedAt.size ? { windowObservedAt } : {}),
		observedAt,
		windows: [...windows.values()],
		credits,
		onDemand: null,
		bankedResets: null,
		plan,
		overage,
	};
};
