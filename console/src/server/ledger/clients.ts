import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { Config, Effect, Schema } from "effect";

export const hashKey = (key: string): string => createHash("sha256").update(key).digest("hex");

const Inventory = Schema.Struct({
	clients: Schema.Array(Schema.Struct({ name: Schema.String, fingerprint: Schema.String })),
});
const isInventory = Schema.is(Inventory);
const Registry = Schema.Union([Inventory, Schema.Record(Schema.String, Schema.String)]);

export class ClientLabels {
	readonly #byHash: ReadonlyMap<string, string>;
	readonly #byPrefix: ReadonlyMap<string, string>;
	constructor(byHash: ReadonlyMap<string, string>, byPrefix: ReadonlyMap<string, string>) {
		this.#byHash = byHash;
		this.#byPrefix = byPrefix;
	}
	static empty(): ClientLabels {
		return new ClientLabels(new Map(), new Map());
	}
	get(hash: string): string | undefined {
		return this.#byHash.get(hash) ?? this.#byPrefix.get(hash.slice(0, 16));
	}
}

export const ClientRegistry = Config.String("GATEWAI_CLIENTS_FILE").pipe(
	Config.withDefault(""),
	Effect.filterOrFail(
		(file) => file !== "",
		() => new Error("unset"),
	),
	Effect.flatMap((file) =>
		Effect.try({
			try: () => JSON.parse(readFileSync(file, "utf8")) as unknown,
			catch: (cause) =>
				new Error(`cannot read ${file}: ${cause instanceof Error ? cause.message : cause}`),
		}),
	),
	Effect.flatMap(Schema.decodeUnknownEffect(Registry)),
	Effect.map((entries): ClientLabels =>
		isInventory(entries)
			? new ClientLabels(
					new Map(),
					new Map(entries.clients.map((c) => [c.fingerprint, c.name] as const)),
				)
			: new ClientLabels(new Map(Object.entries(entries)), new Map()),
	),
	Effect.catch((error) =>
		(error instanceof Error && error.message === "unset"
			? Effect.void
			: Effect.logWarning("clients: registry unavailable", String(error))
		).pipe(Effect.as(ClientLabels.empty())),
	),
);
