![gatewai: CLIProxyAPI with a web UI](docs/gatewai.png)

# uinaf/gatewai

gatewai is [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)
with a few [patches](patches) and a [web UI](console/README.md). Thanks to
Luis Pater, Router-For.ME and the CLIProxyAPI contributors for the proxy and SDK.

The proxy runs on its own. Add the console to check account quotas, look
up requests in the ledger and see which alerts fired.

## Run locally

With the Go version in [.go-version](.go-version), build from the repository root:

```sh
git submodule update --init
scripts/tree.sh
go build -C tree -overlay ../release.json -o ../cli-proxy-api ./cmd/server
cp -i tree/config.example.yaml config.yaml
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

The console requires the v8 management API.
Upgrade the gateway before switching the console and its management URL.

## Documentation

- [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI#readme) and its [management API](https://github.com/router-for-me/CLIProxyAPI/blob/main/docs/management-api-v8.md)
- [Durable usage queue](docs/usage-queue.md), which gatewai adds

## License

[CLIProxyAPI](LICENSE) and the [UI](console/LICENSE) are MIT licensed.
gatewai is maintained by [uinaf](https://github.com/uinaf).
