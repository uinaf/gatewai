# Embed gatewai in Go

[中文](sdk-usage_CN.md)

Follow [local setup](../README.md#run-locally) through provider sign-in.
From the repository root, run `go run ./examples/embed` in place of the CLI.
Check `curl -fsS http://127.0.0.1:8317/healthz`. Press Ctrl+C to shut down.

The [example](../examples/embed/main.go) loads the initial settings with
`sdk/config` and passes the same path to the builder for reloads. Keep the
working directory stable if the path is relative.

## Model catalogs

Gatewai's running updater uses the embedded catalogs when `models.catalog`,
`models.codex-catalog` or `models.devin-catalog` is empty. An explicit URL
or absolute path selects that source even with `--local-model`. A failed
refresh keeps the last valid catalog. Home mode disables the general and
Devin catalogs.

An on-demand refresh before the updater starts or after it stops uses the
caller's fallback settings. With empty sources and local mode off, it can
contact the upstream mirrors. Once the updater is active, an on-demand
refresh skips embedded and disabled sources.

## Use the fork from another module

The fork keeps CLIProxyAPI's module path. A plain `go get` resolves upstream.
To use a local checkout, copy the example into an empty directory beside
`gatewai/` and run:

```sh
go mod init example.com/proxy
go mod edit -replace=github.com/router-for-me/CLIProxyAPI/v8=../gatewai
go mod tidy
go build .
```

The main module owns the replacement. Anyone embedding your library must
choose their own checkout. Keep imports under `github.com/router-for-me/CLIProxyAPI/v8/sdk`.

## Adapt the service

- [Authenticate client requests](sdk-access.md) before choosing a provider.
- [Add a provider](sdk-advanced.md) for a new API or wire format.
- [Reload credentials](sdk-watcher.md) without restarting the service.
- Pass [server options](../sdk/api/options.go) to `WithServerOptions` for
  middleware or extra routes. Protect any routes you add.
