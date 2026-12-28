import { mainWindow } from "#/domain/windows";
import { Config, Schema } from "effect";

import type { Credential } from "#/server/management/credential";

export const PriorityProviders = Config.String("GATEWAI_PRIORITY_BY_RESET").pipe(
	Config.withDefault(""),
	Config.map(
		(value) =>
			new Set(
				value
					.split(",")
					.map((provider) => provider.trim())
					.filter((provider) => provider !== ""),
			),
	),
);

const PINS = /^\s*([a-z0-9-]+:[^,\s]+\s*(,\s*|$))*$/;

export interface Pin {
	readonly provider: string;
	readonly label: string;
}

export const PriorityPins = Config.schema(
	Schema.String.pipe(Schema.check(Schema.isPattern(PINS))),
	"GATEWAI_PRIORITY_PINNED",
).pipe(
	Config.withDefault(""),
	Config.map((value): ReadonlyArray<Pin> =>
		value
			.split(",")
			.map((entry) => entry.trim())
			.filter((entry) => entry !== "")
			.map((entry) => {
				const at = entry.indexOf(":");
				return { provider: entry.slice(0, at), label: entry.slice(at + 1) };
			}),
	),
);

const TIE_MS = 3_600_000;

interface PriorityChange {
	readonly name: string;
	readonly provider: string;
	readonly from: number;
	readonly to: number;
}

const isLive = (credential: Credential): boolean =>
	credential.status === "active" || credential.status === "cooling";

const hasCredits = (credential: Credential): boolean => {
	const credits = credential.quota.credits;
	return credits !== null && (credits.unlimited || credits.balance > 0);
};

const canServe = (credential: Credential): boolean => {
	if (!isLive(credential)) return false;
	const weekly = mainWindow(credential.quota.windows, "weekly");
	if (!weekly) return true;
	return weekly.usedPercent < 100 && weekly.status !== "limited" && weekly.status !== "rejected";
};

const weeklyReset = (credential: Credential, now: number): number | null => {
	if (!canServe(credential)) return null;
	const weekly = mainWindow(credential.quota.windows, "weekly");
	if (!weekly?.resetsAt) return null;
	const at = Date.parse(weekly.resetsAt);
	return Number.isNaN(at) || at <= now ? null : at;
};

export const planPriorities = (
	credentials: ReadonlyArray<Credential>,
	providers: ReadonlySet<string>,
	now: number,
	pins: ReadonlyArray<Pin> = [],
): ReadonlyArray<PriorityChange> =>
	[...new Set([...providers, ...pins.map((pin) => pin.provider)])].flatMap((provider) => {
		const own = credentials.filter((credential) => credential.provider === provider);
		const pinned = pins
			.filter((pin) => pin.provider === provider)
			.flatMap((pin) => own.filter((credential) => credential.label === pin.label))
			.filter(
				(credential) => canServe(credential) || (isLive(credential) && hasCredits(credential)),
			);
		const pinnedNames = new Set(pinned.map((credential) => credential.name));
		const byReset = (providers.has(provider) ? own : [])
			.filter((credential) => !pinnedNames.has(credential.name))
			.flatMap((credential) => {
				const at = weeklyReset(credential, now);
				return at === null ? [] : [{ credential, at }];
			})
			.sort((a, b) => a.at - b.at);
		const groups: Array<Array<(typeof byReset)[number]>> = [];
		for (const entry of byReset) {
			const group = groups.at(-1);
			if (group?.[0] && entry.at - group[0].at < TIE_MS) group.push(entry);
			else groups.push([entry]);
		}
		const ranked = [
			...pinned,
			...groups.flatMap((group) =>
				group
					.sort(
						(a, b) =>
							b.credential.priority - a.credential.priority ||
							a.credential.name.localeCompare(b.credential.name),
					)
					.map(({ credential }) => credential),
			),
		];
		const target = new Map(
			ranked.map((credential, index) => [credential.name, ranked.length - index]),
		);
		return own.flatMap((credential) => {
			const to = target.get(credential.name) ?? 0;
			return to === credential.priority
				? []
				: [{ name: credential.name, provider, from: credential.priority, to }];
		});
	});
