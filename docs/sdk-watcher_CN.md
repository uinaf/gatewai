# 重新加载配置和凭证

[Go SDK](sdk-usage_CN.md) · [English](sdk-watcher.md)

使用文件保存凭证时，请保留[默认监听器](../sdk/cliproxy/watcher.go)。
确保服务可以访问配置文件和 `oauth.auth-dir`。如果修改没有生效，
请先检查进程的工作目录和文件权限。

`WithWatcherFactory` 接收的 [WatcherWrapper](../sdk/cliproxy/types.go)
使用私有回调字段，更新队列也依赖 Go 内部类型。外部模块无法通过这些字段
构造可用的替代实现。要自定义启动时的加载方式，请参阅[构建器](../sdk/cliproxy/builder.go)
中的 `WithTokenClientProvider` 和 `WithAPIKeyClientProvider`。
这两个加载器本身不会订阅后续变更。
