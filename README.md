# Gatewai

Gatewai is a fork of [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)
with a [web UI](console/README.md). Thanks to Luis Pater, Router-For.ME and
the CLIProxyAPI contributors for the proxy and SDK.

We use the UI to check account quotas, look up usage and see alerts. It runs
separately from the proxy. You can use the proxy on its own.

## Run locally

With Go 1.26.10 or later, build from the repository root:

```sh
go build -o cli-proxy-api ./cmd/server
cp config.example.yaml config.yaml
```

In `config.yaml`, set `server.host` to `127.0.0.1`, replace the example
`access.api-keys` with your own and configure a provider. See the
[upstream README](README.upstream.md) for provider and client setup.
The Go module path remains `github.com/router-for-me/CLIProxyAPI/v8`.

```sh
./cli-proxy-api --config config.yaml
```

For the [optional UI](console/README.md), set a separate
`management.secret-key` and keep management access local. The UI has no
login of its own. It uses the `/v0/management` routes in this fork; upstream
[plans to retire those routes](README.upstream.md).

## License

[CLIProxyAPI](LICENSE) and the [UI](console/LICENSE) are MIT licensed.
This fork is maintained by [uinaf](https://github.com/uinaf).
