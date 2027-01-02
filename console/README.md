# uinaf/gatewai console

Run one collector per [gatewai](../README.md) proxy. A second collector can
take usage events before the first one reads them.

## Run

In the proxy's [configuration](https://github.com/router-for-me/CLIProxyAPI/blob/main/config.example.yaml), set `management.secret-key`
to a separate key, leave `management.allow-remote` off and enable
`observability.usage.usage-statistics-enabled` for the ledger. Save the original
key in `/etc/gatewai/management-key` before starting the proxy. The proxy
hashes it in the config file. Give UID 1000 read access to the key file.

Run these commands from `console/` on the same Linux host. The console
connects to `http://127.0.0.1:8317/v8/management`. Keep `HOST=127.0.0.1`:
the console has no login and the image otherwise listens on all interfaces.

```bash
docker build -t gatewai-console:local .
docker run --rm --network host --read-only --tmpfs /tmp \
  -e HOST=127.0.0.1 \
  -v gatewai-console-data:/data \
  -v /etc/gatewai/management-key:/run/secrets/management-key:ro \
  -e GATEWAI_MANAGEMENT_KEY_FILE=/run/secrets/management-key \
  -e GATEWAI_HOST_LABEL=gateway-a \
  gatewai-console:local
```

Open [the console](http://127.0.0.1:8080). If the ledger stays empty, check
[collector health](http://127.0.0.1:8080/healthz). `ok` only means SQLite
responded. Check `collector.blocked` and `collector.lastError`. `pop:`,
`usage batch blocked` and `gateway usage storage failed` mean queue delivery.
`usage:` means provider readings. Quota can still show the last successful
reading.

Upgrade the gateway first. Durable queues require the v8
[acknowledgement endpoint](../docs/usage-queue.md).
When upgrading the console, switch `GATEWAI_MANAGEMENT_URL` to a base ending
in `/v8/management` at the same time. The console rejects a v0 base URL.

Keep `/data` writable by UID 1000. Preserve it across upgrades: SQLite
stores usage history and delivery receipts there. If you set `GATEWAI_USAGE_DB`
on the proxy, preserve that queue file too. Legacy queues consume events on read.
See [settings](.env.example) for client labels and other options.

## Quota history and alerts

Allow at least two hours of readings for a forecast. A reset or a gap
longer than 30 minutes starts a new trend.

Point `GATEWAI_ALERTS_FILE` at your [rules file](alerts.example.json).
Explicitly enable the sample `exhaustion` or `unused` rules.
Set `leadMinutes` for early warnings.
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

The collector waits five seconds between passes. It reads up to four durable
batches per pass, continuing only after a full batch of 500 with more waiting.
A failed write or acknowledgement ends the pass. A malformed durable batch
stays on the gateway and blocks delivery.
Preserve both databases and investigate the producer before resuming.
Older gateways without queue metrics continue one batch per pass.

## Develop

Use Node from [Dockerfile](Dockerfile) and pnpm from [package.json](package.json).
Run `lefthook install` at the root for staged checks, then work in `console/`.

```bash
pnpm install --frozen-lockfile
cp -i .env.example .env.local  # or use 1Password below
```

Configure the gateway URL and key before running doctor. For 1Password,
set `OP_ITEM` to an item with a `management` field, set `GATEWAI_MANAGEMENT_URL`
and run `pnpm run env`. This overwrites `.env.local`. After either setup,
set `GATEWAI_COLLECT=false` there before starting dev if another console
collects from that gateway.

```bash
pnpm run doctor
pnpm run dev                # http://localhost:3000; set PORT if occupied
```

Finish with the [development checks](AGENTS.md#delivery) and image smoke test:

```bash
pnpm run verify
docker build -t gatewai-console:local .
pnpm run smoke gatewai-console:local
```

[Verify](../.github/workflows/verify.yml) tests usage delivery with both builds.
After `pnpm run verify`, run that test locally from `console/`:

```bash
git -C .. submodule update --init
../scripts/tree.sh
go build -C ../tree -o ../console/test-output ./cmd/server
node scripts/management.integration.ts ./test-output
rm test-output
```

The test uses loopback, temporary databases and a synthetic provider. It blocks
v0, drops an acknowledgement request or response, then restarts the console
and checks for one ledger entry and an empty queue.

## License

[MIT](LICENSE).
