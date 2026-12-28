import type { Html } from "effect/ui/html";

import type { BillingSummary } from "#/domain/billing";

import "./billing.css";

const money = (amount: number, currency: string) =>
	amount.toLocaleString("en-US", { style: "currency", currency, currencyDisplay: "code" });

export const BillingTotals = <M>(h: Html.H<M>, billing: BillingSummary) =>
	h.div.class("billing-meta").children(
		h.span("monthly spend"),
		billing.totals.map(({ currency, monthly }) =>
			h.span.class("billing-total").children(money(monthly, currency)),
		),
		billing.unknown > 0 ? h.span.children(`${billing.unknown} unpriced`) : null,
	);
