# 验证客户端请求

[Go SDK](sdk-usage_CN.md) · [English](sdk-access.md)

在[配置文件](../config.example.yaml)中设置 `access.api-keys`。客户端密钥、服务商凭证
和管理密钥应分别保管。未配置验证器时，[管理器](../sdk/access/manager.go)
返回 `(nil, nil)`。受保护的请求必须有明确的调用者身份。

要自定义验证，请实现 [access.Provider](../sdk/access/registry.go)，并在 `Build`
前调用 `access.RegisterProvider`。即使传入自己的管理器，[构建器](../sdk/cliproxy/builder.go)
也会用进程注册表设置验证器列表。独立使用管理器时可直接调用 `SetProviders`。

遇到其他认证方式时返回 `NewNotHandledError()`。凭证缺失或无效时，后续验证器仍可尝试。
要立即拒绝请求，请返回 `NewDeniedError`。验证成功时返回稳定的身份标识，
不要在元数据或[错误信息](../sdk/access/errors.go)中包含密钥。
