package pluginhost

import (
	"context"
	"fmt"
	"testing"

	"github.com/router-for-me/CLIProxyAPI/v8/sdk/config"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
)

func TestUinafSchedulerPickRetriesThroughSecondHotReload(t *testing.T) {
	var h *Host
	var cfg2, cfg3 *config.Config
	pluginsDir, _ := makeVersionedPluginDir(t, "alpha", "1.0.0")

	client := func(onPick func()) *lifecycleTestClient {
		return &lifecycleTestClient{call: func(_ context.Context, method string, _ []byte) ([]byte, error) {
			switch method {
			case pluginabi.MethodPluginRegister:
				return lifecycleRegistrationResult(schedulerAndManagementTestPlugin("alpha"))
			case pluginabi.MethodPluginQuiesce:
				return marshalRPCResult(rpcEmptyResponse{})
			case pluginabi.MethodSchedulerPick:
				onPick()
				return marshalRPCResult(pluginapi.SchedulerPickResponse{Handled: false})
			default:
				return nil, fmt.Errorf("unexpected method %s", method)
			}
		}}
	}

	v1 := client(func() { h.ApplyConfig(context.Background(), cfg2) })
	v2 := client(func() { h.ApplyConfig(context.Background(), cfg3) })
	v3 := &lifecycleTestClient{call: func(_ context.Context, method string, _ []byte) ([]byte, error) {
		switch method {
		case pluginabi.MethodPluginRegister:
			return lifecycleRegistrationResult(schedulerAndManagementTestPlugin("alpha"))
		case pluginabi.MethodPluginQuiesce:
			return marshalRPCResult(rpcEmptyResponse{})
		case pluginabi.MethodSchedulerPick:
			return marshalRPCResult(pluginapi.SchedulerPickResponse{Handled: true, AuthID: "auth-1"})
		default:
			return nil, fmt.Errorf("unexpected method %s", method)
		}
	}}

	h = NewForTest(&sequencePluginLoader{clients: []pluginClient{v1, v2, v3}})
	t.Cleanup(h.ShutdownAll)
	h.ApplyConfig(context.Background(), versionedPluginHostConfig(t, pluginsDir, "1.0.0"))
	writeVersionedPluginFile(t, pluginsDir, "alpha", "2.0.0")
	writeVersionedPluginFile(t, pluginsDir, "alpha", "3.0.0")
	cfg2 = versionedPluginHostConfig(t, pluginsDir, "2.0.0")
	cfg3 = versionedPluginHostConfig(t, pluginsDir, "3.0.0")

	resp, handled, errPick := h.PickAuth(context.Background(), schedulerRequest("auth-1"))
	if errPick != nil || !handled || resp.Reject || resp.AuthID != "auth-1" {
		t.Fatalf("PickAuth() across two hot reloads = (%#v, %v, %v), want handled auth-1", resp, handled, errPick)
	}
}
