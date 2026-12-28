# Add a provider

[Go SDK](sdk-usage.md) · [中文](sdk-advanced_CN.md)

Start with the [custom provider example](../examples/custom-provider/main.go).
It sends requests to a public echo service. Use synthetic data only.

1. Implement [ProviderExecutor](../sdk/cliproxy/auth/conductor.go). Register
   it with the core auth manager and pass that manager to `WithCoreAuthManager`.
   A standalone manager needs its own executors.
2. If the client and provider use different formats, register the request
   and response transforms together in the [translator registry](../sdk/translator/registry.go).
   Test both ordinary responses and streaming chunks.
3. Register models under the credential ID with `GlobalModelRegistry().RegisterClient`.
   Use the same provider key as the executor. Remove the registration when
   the credential goes away.

`ExecuteStream` returns a stream result. Check the error before reading
`result.Chunks`. If you use `HttpRequest` directly, close the response body.
