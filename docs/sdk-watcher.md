# Reload configuration and credentials

[Go SDK](sdk-usage.md) · [中文](sdk-watcher_CN.md)

For file-backed credentials, keep the default [watcher](../sdk/cliproxy/watcher.go).
Give the service access to the config path and `oauth.auth-dir`. If a change
doesn't appear, check the running process's working directory and file
permissions before restarting it.

`WithWatcherFactory` accepts a [WatcherWrapper](../sdk/cliproxy/types.go),
but its callbacks are private and the update queue uses an internal Go type.
External modules cannot construct a working replacement from those fields.
For custom initial loading, see `WithTokenClientProvider` and
`WithAPIKeyClientProvider` in the [builder](../sdk/cliproxy/builder.go).
Those loaders alone don't subscribe to later changes.
