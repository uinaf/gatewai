![gatewai: a fork of CLIProxyAPI with a web UI](docs/gatewai.png)

# uinaf/gatewai

gatewai is a fork of [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)
with a [web UI](console/README.md). Thanks to Luis Pater, Router-For.ME and
the CLIProxyAPI contributors for the proxy and SDK.

The proxy runs on its own. Add the console to check account quotas, look
up requests in the ledger and see which alerts fired.

## Run locally

With Go 1.26.10 or later, build from the repository root:

```sh
go build -o cli-proxy-api ./cmd/server
cp -i config.example.yaml config.yaml
```

In `config.yaml`, set `server.host` to `127.0.0.1`, replace the example
`access.api-keys` with your own and [configure a provider](https://help.router-for.me/).
For example, run `./cli-proxy-api --config config.yaml --codex-login` to
sign in to Codex. Then start the proxy:

```sh
./cli-proxy-api --config config.yaml
```

Check `curl -fsS http://127.0.0.1:8317/healthz` in another terminal.
Point OpenAI clients at `http://127.0.0.1:8317/v1` with a client key.

## Add the console

Follow the [console setup](console/README.md#run). The console has no login
of its own. Keep it on loopback unless an authenticated proxy protects it.

This fork still serves the `/v0/management` routes the console uses.
Upstream [plans to retire them](https://github.com/router-for-me/CLIProxyAPI/blob/v8.1.40/README.md)
on January 1, 2027 at 00:00 UTC. Use the [v8 management API](docs/management-api-v8.md)
for new integrations.

## CLIProxyAPI documentation

- CLIProxyAPI v8.1.40: [English](https://github.com/router-for-me/CLIProxyAPI/blob/v8.1.40/README.md) · [中文](https://github.com/router-for-me/CLIProxyAPI/blob/v8.1.40/README_CN.md) · [日本語](https://github.com/router-for-me/CLIProxyAPI/blob/v8.1.40/README_JA.md)
- [Claude Code with a Codex backend](examples/claude-code-codex/README.md)
- [Embed the proxy in Go](docs/sdk-usage.md) · [中文](docs/sdk-usage_CN.md)

## License

[CLIProxyAPI](LICENSE) and the [UI](console/LICENSE) are MIT licensed.
This fork is maintained by [uinaf](https://github.com/uinaf).
