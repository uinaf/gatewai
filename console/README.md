# gatewai web UI

Run one console beside each [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)
gateway to track quota, how fast each account uses it, and incidents.

## Run

Build from `console/` on Linux. Give UID 1000 write access to `/data` for SQLite.
The console has no login. Keep it on loopback behind operator authentication.
Put the proxy's management key in `/etc/gatewai/management-key`, readable by
UID 1000. The default management URL is `http://127.0.0.1:8317/v0/management`.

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

- With host networking, set `HOST=127.0.0.1`. The image defaults to `0.0.0.0:8080`.
- If the gateway sets `GATEWAI_USAGE_DB`, preserve the database and delivery
  receipts across restarts. Legacy gateways delete events on read.
- See [settings](.env.example) and [alert rules](alerts.example.json).
- `GATEWAI_CLIENTS_FILE` names client keys in stored requests.
- `GET /healthz` reports collector and usage-read health. A failing usage read
  shows there as a `usage` error while the quota keeps its last good value.

## Quota history and alerts

The collector saves changes and samples unchanged provider observations
every ten minutes. A gap over 30 minutes breaks the trend. Forecasts use
up to 24 hours since the last gap or reset. Allow at least two hours of
readings. Weekly comparisons cover the last five weeks.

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

## Develop

Use Node 26 and the pnpm version in `package.json`. Run `lefthook install`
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
docker build -t gatewai-console:local .
pnpm run smoke gatewai-console:local
```

## License

[MIT](LICENSE).
