# console

Operator console for one CLIProxyAPI gateway. Run and develop:
[README.md](README.md).

## Stack and boundaries

- Before writing Effect code, read `node_modules/effect/AGENTS.md` and its UI
  guides. Keep `effect` pinned while `effect/ui` is unstable. Review release
  notes before upgrades.
- Give each query a file in `src/queries/`. Keep Commands in the component
  that runs them. Each component provides its Layers. Use `XNoDeps` in tests.
- Render skeletons on the server. Fetch views in the browser through
  [ConsoleApi](src/services/ConsoleApi.ts). Share the [HttpApi](src/domain/api.ts)
  with the [server](src/server/http.ts). Never send raw request rows to the browser.
- Only [management](src/server/management/) talks to the proxy management API.
  Strip unknown fields on decode. Keep server code in `src/server/`, `src/db/`
  or `src/host.ts`. Keep `dist` pure JavaScript. Only the runtime image varies by platform.
- Add the next [migration](src/db/migrations.ts) ID. Production has already
  applied earlier migrations.

## Invariants

- Run one console per proxy. Each heartbeat needs one feeder. Never retry a
  `usage-queue` pop: legacy gateways consume events on read. Retry an alert
  message only on HTTP 429 or a failed connection.
- Allow writes only for cooldown resets and opt-in `GATEWAI_PRIORITY_BY_RESET`
  changes. Keep config editing, plugins and OAuth enrollment out of the console.
- Read the production management key from a file. Keep it out of git, logs,
  fixtures and the client bundle. Redact captures. Store only SHA-256 hashes of client keys.
- Get site addresses and vault paths from the operator environment or mounted
  files. Hosts receive per-rule Better Stack heartbeat URLs, never an API token.
- Show the most urgent account state first. Keep the layout stable during
  loading, refresh and errors. Explain missing quota in one line in the meter’s place.
  Use dark `@uinaf/design` tokens and distinguish series by more than colour.
  Import `@uinaf/design/css` once in `src/styles.css`.

## Delivery

Run `pnpm exec vp test run --since-last-run` here while iterating.
Finish with `pnpm run verify` and the [image smoke test](README.md#develop).
Keep live gateway addresses, data and credentials out of test fixtures.
