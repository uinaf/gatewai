import { Effect } from "effect";

import type { LedgerQuery, LedgerView, Preset } from "#/domain/views";
import { isMainWindow, windowKind } from "#/domain/windows";
import { quotaAnalysis } from "#/server/ledger/analysis";
import { credentialNames, quotaHistory } from "#/server/ledger/queries";
import { readCollectorState } from "#/server/ledger/store";
import { HostLabel } from "#/server/views/pools";

const PRESET_MS: Record<Preset, number> = {
	"24h": 24 * 3_600_000,
	"7d": 7 * 86_400_000,
	"30d": 30 * 86_400_000,
};

const accountBurn = Effect.fnUntraced(function* (
	{ name, label, provider }: { name: string; label: string; provider: string },
	now: number,
	preset: Preset,
	scope: "current" | "cycles",
) {
	const at = new Date(now).toISOString();
	const range = { from: new Date(now - PRESET_MS[preset]).toISOString(), to: at };
	const { weekly, forecasts, cycles } = yield* quotaAnalysis(name, at, scope);
	const forecast = forecasts.find(
		(item) => isMainWindow(item.label) && windowKind(item.label) === "weekly",
	);
	const history = (yield* quotaHistory(name, range)).flatMap(
		({ label: window, at: seen, usedPercent, reset, gap }) =>
			isMainWindow(window) && windowKind(window) === "weekly"
				? [{ at: seen, usedPercent, reset, ...(gap ? { gap } : {}) }]
				: [],
	);
	return {
		name,
		label,
		provider,
		...(weekly ? { weekly } : {}),
		etaAt: forecast?.confidence === "ok" ? forecast.etaAt : null,
		range,
		history,
		cycles,
	};
});

export const ledgerView = (query: LedgerQuery, operator: string | null) =>
	Effect.gen(function* () {
		const host = yield* HostLabel;
		const now = Date.now();
		const names = yield* credentialNames;
		const accounts = yield* Effect.forEach(
			names.filter((account) => !account.archived),
			(account) =>
				Effect.map(accountBurn(account, now, "7d", "current"), ({ cycles: _, ...burn }) => burn),
		);
		const chosen = names.find((account) => account.name === query.credential);
		const state = yield* readCollectorState;
		return {
			ok: true as const,
			host,
			operator,
			fetchedAt: new Date(now).toISOString(),
			observedAt: state.lastSnapshotAt,
			query,
			accounts,
			archived: names
				.filter((account) => account.archived)
				.map(({ name, label, provider }) => ({ name, label, provider })),
			selected: chosen ? yield* accountBurn(chosen, now, query.preset, "cycles") : null,
			queue: state.queue,
			error: state.lastError ?? (state.storageError ? "gateway usage storage failed" : null),
		} satisfies LedgerView;
	});
