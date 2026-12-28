import type { Html } from "effect/ui/html";

import { PastWeeks } from "#/components/analysis";
import { burnState, lastReading } from "#/components/burn";
import { AccountChart } from "#/components/ledger/account-chart";
import { ProviderMark } from "#/components/marks";
import type { quietLink } from "#/components/quiet-link";
import { Identity, Reading } from "#/components/tile";
import { dayMonth, until } from "#/domain/time";
import type { Credential, LedgerAccount, LedgerLoaded } from "#/domain/views";

type Selected = NonNullable<LedgerLoaded["selected"]>;

const amount = (value: number) => value.toFixed(2);

export const bankedFact = (
	banked: (typeof Credential.Type)["quota"]["bankedResets"],
	now: number,
): string | null => {
	if (!banked) return null;
	const { available, expiresAt } = banked;
	if (!expiresAt) return available ? String(available) : null;
	if (Date.parse(expiresAt) <= now) return available > 1 ? String(available - 1) : null;
	return available
		? `${available}, ${available === 1 ? "" : "first "}expires in ${until(expiresAt, now)}`
		: null;
};

const facts = (
	account: LedgerAccount,
	credential: typeof Credential.Type | undefined,
	now: number,
): ReadonlyArray<readonly [string, string]> => {
	const { weekly } = account;
	const { stale, eta } = burnState(account, now);
	const quota = credential?.quota;
	const billing = credential?.billing;
	const renewsAt = billing?.renewsAt ?? credential?.renewsAt;
	const plan = billing?.plan ?? quota?.plan ?? credential?.plan;
	const price =
		billing?.amount != null && billing.currency
			? `${amount(billing.amount)} ${billing.currency}${billing.interval === "annual" ? " a year" : ""}`
			: null;
	const rows: ReadonlyArray<readonly [string, string | null | undefined]> = [
		["runs out", eta ? `≈ ${until(eta, now)}` : null],
		["resets", weekly?.resetsAt && !stale ? until(weekly.resetsAt, now) : null],
		[
			"renews",
			renewsAt ? `${billing?.estimated === false ? "" : "≈ "}${dayMonth(renewsAt)}` : null,
		],
		["plan", [plan, price].filter(Boolean).join(" · ")],
		["banked resets", bankedFact(quota?.bankedResets ?? null, now)],
		[
			"credits",
			quota?.credits?.unlimited
				? "unlimited"
				: quota?.credits?.balance
					? amount(quota.credits.balance)
					: null,
		],
		[
			"on-demand",
			quota?.onDemand
				? `${amount(quota.onDemand.usedCents / 100)} of ${amount(quota.onDemand.capCents / 100)}`
				: null,
		],
	];
	return rows.flatMap(([name, value]) => (value ? [[name, value] as const] : []));
};

export const AccountView = <M>(
	h: Html.H<M>,
	options: {
		readonly accounts: ReadonlyArray<LedgerAccount>;
		readonly selected: Selected | null;
		readonly credential: typeof Credential.Type | undefined;
		readonly now: number;
		readonly link: (name: string) => ReturnType<typeof quietLink<M>>;
	},
) => {
	const { accounts, selected, credential, now, link } = options;
	const tabs = h.nav
		.class("account-tabs")
		.attr("aria-label", "accounts")
		.children(
			accounts.map((account) => {
				const last = account.history.at(-1);
				const left = account.weekly?.left ?? (last ? 100 - last.usedPercent : null);
				return link(account.name)
					.key(account.name)
					.attrs({
						"aria-current": account.name === selected?.name ? "page" : undefined,
						"aria-label": `${account.provider} ${account.label}`,
						title: account.label,
					})
					.children(
						ProviderMark(h, account.provider),
						left === null ? "—" : `${Math.round(left)}%`,
					);
			}),
		);
	if (!selected)
		return h.div.children(tabs, h.p.class("u-meta").children("this account is not recorded."));
	const { stale, eta } = burnState(selected, now);
	const { weekly } = selected;
	const details = facts(selected, credential, now);
	return h.div.children(
		tabs,
		h.section
			.class("account-panel", "u-ticks")
			.children(
				h.div
					.class("account-head")
					.children(
						Identity(h, selected.provider, selected.provider, selected.label),
						Reading(h, weekly?.burned ?? null, { quiet: stale || !weekly?.burned }),
					),
				AccountChart(h, { key: selected.name, props: { account: selected, eta } }),
				stale && weekly
					? h.p.class("tile-foot").children(lastReading(weekly.observedAt, now))
					: null,
				details.length
					? h.dl
							.class("account-facts")
							.children(
								details.map(([name, value]) => h.div.key(name).children(h.dt(name), h.dd(value))),
							)
					: null,
			),
		PastWeeks(h, selected.cycles, now),
	);
};
