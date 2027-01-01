# uinaf/gatewai console

Run one collector per [gatewai](../README.md) proxy. A second collector can
take usage events before the first one reads them.

## Run

In the proxy's [configuration](../config.example.yaml), set `management.secret-key`
to a separate key, leave `management.allow-remote` off and enable
`observability.usage.usage-statistics-enabled` for the ledger. Save the original
key in `/etc/gatewai/management-key` before starting the proxy. The proxy
hashes it in the config file. Give UID 1000 read access to the key file.

Run these commands from `console/` on the same Linux host. The console
connects to `http://127.0.0.1:8317/v8/management`. Keep `HOST=127.0.0.1`:
the console has no login and the image otherwise listens on all interfaces.

```bash
docker build --build-arg NODE_VERSION="$(cat .node-version)" -t gatewai-console:local .
docker run --rm --network host --read-only --tmpfs /tmp \
  -e HOST=127.0.0.1 \
  -v gatewai-console-data:/data \
  -v /etc/gatewai/management-key:/run/secrets/management-key:ro \
  -e GATEWAI_MANAGEMENT_KEY_FILE=/run/secrets/management-key \
  -e GATEWAI_HOST_LABEL=gateway-a \
  gatewai-console:local
```

Open [the console](http://127.0.0.1:8080). If the ledger stays empty,
check [collector health](http://127.0.0.1:8080/healthz) for a `usage` error.
Quota can still show the last successful reading.

Upgrade the gateway first. Durable queues require the v8
[acknowledgement endpoint](../docs/management-api-v8.md#operational-endpoints).
When upgrading the console, switch `GATEWAI_MANAGEMENT_URL` to a base ending
in `/v8/management` at the same time. The console rejects a v0 base URL.

Keep `/data` writable by UID 1000. Preserve it across upgrades: SQLite
stores usage history and delivery receipts there. If you set `GATEWAI_USAGE_DB`
on the proxy, preserve that queue file too. Legacy queues consume events on read.
See [settings](.env.example) for client labels and other options.

## Quota history and alerts

Allow at least two hours of readings for a forecast. A reset or a gap
longer than 30 minutes starts a new trend.

Enable the sample `exhaustion` or `unused` rules explicitly in your
[alerts file](alerts.example.json). Set `leadMinutes` for early warnings.
For unused quota, choose two to four consecutive complete weekly cycles
and a minimum unused percentage. Use `GATEWAI_CONSOLE_URL` for Ledger links.

## Subscription costs

Set `GATEWAI_SUBSCRIPTIONS_FILE` to a read-only JSON file. Group account names
from `/api/pools` under one subscription when they share a bill. For example:

```json
{
	"subscriptions": [
		{
			"accounts": ["claude-studio.json", "claude-personal.json"],
			"plan": "Team",
			"amount": 240,
			"currency": "USD",
			"interval": "annual",
			"renewsAt": "2027-06-01"
		}
	]
}
```

Use each account once. Only `accounts` is required. Use currency units and
a three-letter currency code. Monthly totals include a subscription once if
any member is present. Annual prices count as one twelfth per month.
Update explicit renewal dates after payment. Past dates become unknown.
Provider estimates assume monthly billing. Quota resets never imply a payment.

### Usage delivery

Ledger and `/healthz` show the last durable queue read, before acknowledgement.
Depth includes the returned batch. Oldest age counts from enqueue time.
The loss count tracks failed publishes since queue creation or upgrade.
During a storage outage, counts stay in memory until a successful flush.
Restarting before that flush loses those increments.

Every five seconds the collector can drain up to four batches of 500 when
the gateway reports more waiting. A failed write or acknowledgement stops
the pass. A malformed batch stays on the gateway and blocks delivery.
Preserve both databases and investigate the producer before resuming.
Older gateways without queue metrics continue one batch per pass.

## Develop

Use the Node version in [.node-version](.node-version) and the pnpm version in
[package.json](package.json). Run `lefthook install`
from the repository root for staged-file checks. Run the commands below from `console/`.
Set `GATEWAI_COLLECT=false` in `.env.local` when another console is collecting
from the same gateway.

```bash
pnpm install --frozen-lockfile
cp .env.example .env.local  # configure the gateway before running doctor
pnpm run doctor
pnpm run dev                # http://localhost:3000; set PORT if occupied
```

To generate `.env.local` from a 1Password item with a `management` field,
set `OP_ITEM` and `GATEWAI_MANAGEMENT_URL`, then run `pnpm run env`.

Run the [development checks](AGENTS.md#delivery) or test the image locally:

```bash
pnpm run verify
docker build --build-arg NODE_VERSION="$(cat .node-version)" -t gatewai-console:local .
pnpm run smoke gatewai-console:local
```

[Verify](../.github/workflows/verify.yml) reuses the gateway and console builds
to test usage delivery. It skips this step when the diff contains only Markdown
or files under `docs/`. To run it locally after building the console:

```bash
go build -C .. -o console/test-output ./cmd/server
node scripts/management.integration.ts ./test-output
rm test-output
```

The test uses loopback, temporary databases and a synthetic provider. It blocks
v0, drops an acknowledgement request or response, then restarts the console
and checks for one ledger entry and an empty queue.

## License

[MIT](LICENSE).
