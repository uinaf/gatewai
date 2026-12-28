# 接入新的服务商

[Go SDK](sdk-usage_CN.md) · [English](sdk-advanced.md)

参考[自定义服务商示例](../examples/custom-provider/main.go)。示例会向公共回显服务
发送请求，请只使用模拟数据。

1. 实现 [ProviderExecutor](../sdk/cliproxy/auth/conductor.go)，向核心认证管理器注册
   执行器，再通过 `WithCoreAuthManager` 传入管理器。独立运行管理器时也要注册执行器。
2. 当客户端和服务商的格式不同时，在[转换器注册表](../sdk/translator/registry.go)
   中同时注册请求和响应转换函数。分别测试普通响应和流式数据块。
3. 用 `GlobalModelRegistry().RegisterClient` 按凭证 ID 注册模型。服务商标识应与
   执行器一致。删除凭证时一并注销模型。

调用 `ExecuteStream` 后先检查错误，再读取 `result.Chunks`。
直接调用 `HttpRequest` 时，记得关闭响应体。
