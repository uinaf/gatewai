# Authenticate client requests

[Go SDK](sdk-usage.md) · [中文](sdk-access_CN.md)

Set `access.api-keys` in [config.yaml](../config.example.yaml) for the
built-in client check. Keep provider credentials and the management key
separate. An empty [access manager](../sdk/access/manager.go) returns
`(nil, nil)`. Require a principal before serving a protected request.

For a custom check, implement [access.Provider](../sdk/access/registry.go).
Call `access.RegisterProvider` before `Build`: the [builder](../sdk/cliproxy/builder.go)
sets the manager's providers from the process registry, even when you pass
your own manager. For standalone use, call `SetProviders` directly.

Return `NewNotHandledError()` for an unrelated scheme. A missing or invalid
credential lets the next provider try. Use `NewDeniedError` for a decision
that must stop the chain. On success, return a stable principal and keep
secrets out of metadata and [errors](../sdk/access/errors.go).
