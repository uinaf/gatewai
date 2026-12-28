import { Cause, Option } from "effect";
import { AsyncResult } from "effect/reactivity";

import { ViewError } from "#/domain/views";

interface ViewState<A> {
	readonly data: A | undefined;
	readonly error: ViewError | null;
	readonly fetching: boolean;
	readonly loading: boolean;
}

const errorOf = (cause: Cause.Cause<ViewError>) =>
	Option.getOrElse(
		Cause.findErrorOption(cause),
		() =>
			new ViewError({
				host: "",
				operator: null,
				reason: "render",
				message: "the console failed to load this view",
			}),
	);

export const viewState = <A>(result: AsyncResult.AsyncResult<A, ViewError>): ViewState<A> => {
	const previous = AsyncResult.isFailure(result)
		? Option.getOrUndefined(result.previousSuccess)
		: AsyncResult.isSuccess(result)
			? result
			: undefined;
	return {
		data: previous?.value,
		error: AsyncResult.isFailure(result) ? errorOf(result.cause) : null,
		fetching: result.waiting && previous !== undefined,
		loading: AsyncResult.isInitial(result),
	};
};
