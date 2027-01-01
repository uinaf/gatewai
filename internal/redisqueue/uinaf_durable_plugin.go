package redisqueue

import coreusage "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/usage"

func uinafPublishDurable(detail requestDetail, tokens coreusage.TokenBreakdown, provider, model, effort, tier, key string) bool {
	if Durable == nil {
		return false
	}
	Durable.publish(detail, tokens, provider, model, effort, tier, key)
	return true
}
