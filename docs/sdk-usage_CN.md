# 在 Go 中嵌入 gatewai

[English](sdk-usage.md)

按照[本地设置](../README.md#run-locally)完成配置和登录。在仓库根目录运行
`go run ./examples/embed`，不要同时启动占用同一端口的 CLI。
用 `curl -fsS http://127.0.0.1:8317/healthz` 检查服务，按 Ctrl+C 退出。

[示例](../examples/embed/main.go)通过 `sdk/config` 加载初始配置，并把同一路径
传给构建器供重新加载时使用。若使用相对路径，请保持工作目录不变。

## 在其他模块中使用此分支

gatewai 沿用 CLIProxyAPI 的模块路径。直接执行 `go get` 会下载上游代码。
要使用本地版本，请在 `gatewai/` 旁新建空目录，将示例复制进去，然后执行：

```sh
go mod init example.com/proxy
go mod edit -replace=github.com/router-for-me/CLIProxyAPI/v8=../gatewai
go mod tidy
go build .
```

`replace` 由主模块指定。使用你的库时，调用方需要自行指定本地路径。
请从 `github.com/router-for-me/CLIProxyAPI/v8/sdk` 导入公开包。

## 扩展服务

- [验证客户端请求](sdk-access_CN.md)
- [接入新的服务商](sdk-advanced_CN.md)
- [重新加载凭证](sdk-watcher_CN.md)
- 通过 `WithServerOptions` 添加[中间件或路由](../sdk/api/options.go)。新增路由需要单独配置访问控制。
