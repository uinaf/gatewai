import { Stream } from "effect";
import { Subscription } from "effect/ui";

export const clock = <M>(toMessage: (now: number) => M) =>
	Subscription.make(
		"clock",
		Stream.tick("1 second").pipe(Stream.map(() => toMessage(Math.floor(Date.now() / 1000) * 1000))),
	);
