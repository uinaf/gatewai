package cliproxy

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/router-for-me/CLIProxyAPI/v8/internal/registry"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/config"
)

func TestServiceRun_RegistersStoredAuthModelsBeforeServing(t *testing.T) {
	claudeModels := registry.GetStaticModelDefinitionsByChannel("claude")
	if len(claudeModels) == 0 {
		t.Fatal("embedded catalog has no claude models")
	}
	model := claudeModels[0].ID

	listener, errListen := net.Listen("tcp", "127.0.0.1:0")
	if errListen != nil {
		t.Fatalf("reserve port: %v", errListen)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	_ = listener.Close()

	authDir := t.TempDir()
	authID := "claude-startup-models@example.com.json"
	authJSON := []byte(`{"type":"claude","email":"startup-models@example.com","access_token":"test-token"}`)
	if errWrite := os.WriteFile(filepath.Join(authDir, authID), authJSON, 0o600); errWrite != nil {
		t.Fatalf("write auth file: %v", errWrite)
	}
	cfgPath := filepath.Join(authDir, "config.yaml")
	if errWrite := os.WriteFile(cfgPath, []byte("{}"), 0o644); errWrite != nil {
		t.Fatalf("write config: %v", errWrite)
	}
	t.Cleanup(func() { GlobalModelRegistry().UnregisterClient(authID) })

	providersAtStart := make(chan []string, 1)
	service, errBuild := NewBuilder().
		WithConfig(&config.Config{Host: "127.0.0.1", Port: port, AuthDir: authDir}).
		WithConfigPath(cfgPath).
		WithHooks(Hooks{OnBeforeStart: func(*config.Config) {
			providersAtStart <- registry.GetGlobalRegistry().GetModelProviders(model)
		}}).
		Build()
	if errBuild != nil {
		t.Fatalf("build service: %v", errBuild)
	}

	ctx, cancel := context.WithCancel(context.Background())
	runDone := make(chan error, 1)
	go func() { runDone <- service.Run(ctx) }()

	select {
	case providers := <-providersAtStart:
		if !slices.Contains(providers, "claude") {
			t.Errorf("providers for %s when the server starts = %v, want claude", model, providers)
		}
	case errRun := <-runDone:
		t.Fatalf("service.Run exited before starting the server: %v", errRun)
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for the server to start")
	}

	cancel()
	select {
	case errRun := <-runDone:
		if errRun != nil && !errors.Is(errRun, context.Canceled) {
			t.Fatalf("service.Run: %v", errRun)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for service.Run to exit")
	}
}
