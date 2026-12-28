import { Effect, Schema } from "effect";
import type { AsyncResult } from "effect/reactivity";
import { Command, type Query } from "effect/ui";
import type { Html } from "effect/ui/html";

import { clock } from "#/components/clock";
import { QueryStatus } from "#/components/query-state";
import type { ViewError } from "#/domain/views";
import { viewState } from "#/queries/view-state";

export const FrameMessages = {
	Ticked: { now: Schema.Number },
	ClickedRetry: {},
};

export const refetchCommand = (key: string, query: Query.Target) => {
	class Refetch extends Command.Service<Refetch>()(key, { invalidates: () => [query] }) {
		static readonly layer = this.toLayer(() => Effect.void);
	}
	return Refetch;
};

export const frameClock = <M>(messages: { readonly Ticked: (fields: { now: number }) => M }) =>
	clock((now) => messages.Ticked({ now }));

export const pageFrame = <A extends { readonly fetchedAt: string }, M>(
	h: Html.H<M>,
	options: {
		readonly result: AsyncResult.AsyncResult<A, ViewError>;
		readonly now: number | null;
		readonly retry: M;
		readonly reportFirstLoadError?: boolean;
	},
) => {
	const { data: view, ...state } = viewState(options.result);
	const reportError = view !== undefined || options.reportFirstLoadError !== false;
	const status = QueryStatus(h, {
		fetching: state.fetching,
		loading: state.loading,
		error: reportError ? (state.error?.message ?? null) : null,
		retry: options.retry,
	});
	return view === undefined
		? { ...state, status, data: undefined, now: options.now }
		: { ...state, status, data: view, now: options.now ?? Date.parse(view.fetchedAt) };
};
