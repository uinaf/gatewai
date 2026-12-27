package cliproxy

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/router-for-me/CLIProxyAPI/v8/sdk/config"
)

func TestServiceRun_ServesNoAIStudioRelay(t *testing.T) {
	listener, errListen := net.Listen("tcp", "127.0.0.1:0")
	if errListen != nil {
		t.Fatalf("reserve port: %v", errListen)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	_ = listener.Close()

	authDir := t.TempDir()
	cfgPath := filepath.Join(authDir, "config.yaml")
	if errWrite := os.WriteFile(cfgPath, []byte("{}"), 0o644); errWrite != nil {
		t.Fatalf("write config: %v", errWrite)
	}

	service, errBuild := NewBuilder().
		WithConfig(&config.Config{Host: "127.0.0.1", Port: port, AuthDir: authDir}).
		WithConfigPath(cfgPath).
		Build()
	if errBuild != nil {
		t.Fatalf("build service: %v", errBuild)
	}

	ctx, cancel := context.WithCancel(context.Background())
	runDone := make(chan error, 1)
	go func() { runDone <- service.Run(ctx) }()
	t.Cleanup(func() {
		cancel()
		select {
		case errRun := <-runDone:
			if errRun != nil && !errors.Is(errRun, context.Canceled) {
				t.Errorf("service.Run: %v", errRun)
			}
		case <-time.After(10 * time.Second):
			t.Error("timed out waiting for service.Run to exit")
		}
	})

	base := fmt.Sprintf("http://127.0.0.1:%d", port)
	client := &http.Client{Timeout: time.Second}
	deadline := time.Now().Add(10 * time.Second)
	for {
		resp, errGet := client.Get(base + "/healthz")
		if errGet == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				break
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("server did not become healthy: %v", errGet)
		}
		select {
		case errRun := <-runDone:
			t.Fatalf("service.Run exited before serving: %v", errRun)
		case <-time.After(50 * time.Millisecond):
		}
	}

	resp, errGet := client.Get(base + "/v1/ws")
	if errGet != nil {
		t.Fatalf("GET /v1/ws: %v", errGet)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("GET /v1/ws status = %d, want %d: the AI Studio relay route must not exist", resp.StatusCode, http.StatusNotFound)
	}
	if service.wsGateway != nil {
		t.Fatal("websocket gateway was built")
	}
}
