package handlers

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/interfaces"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/registry"
	coreauth "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/auth"
	coreexecutor "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/executor"
	sdkconfig "github.com/router-for-me/CLIProxyAPI/v8/sdk/config"
)

func uinafTestFingerprint(key string) string {
	sum := sha256.Sum256([]byte(key))
	return hex.EncodeToString(sum[:])[:16]
}

// UseUinafClientProvidersForTest serves uinaf-codex-model from codex and the
// newer uinaf-claude-model from claude, and limits restricted-key to codex and
// full-key to every provider, until the test ends. Exported for the tests that
// live outside this package to import the API handlers.
func UseUinafClientProvidersForTest(t *testing.T) {
	t.Helper()
	modelRegistry := registry.GetGlobalRegistry()
	// Far-future creation times make these the newest models, which "auto" picks.
	modelRegistry.RegisterClient("uinaf-client-providers-codex", "codex", []*registry.ModelInfo{{ID: "uinaf-codex-model", Object: "model", Created: 4102444800}})
	modelRegistry.RegisterClient("uinaf-client-providers-claude", "claude", []*registry.ModelInfo{{ID: "uinaf-claude-model", Object: "model", Created: 4102444801}})
	t.Cleanup(func() {
		modelRegistry.UnregisterClient("uinaf-client-providers-codex")
		modelRegistry.UnregisterClient("uinaf-client-providers-claude")
	})

	inventory := filepath.Join(t.TempDir(), "clients.json")
	if err := os.WriteFile(inventory, []byte(`{"version":1,"clients":[
		{"name":"restricted","fingerprint":"`+uinafTestFingerprint("restricted-key")+`","providers":["codex"]},
		{"name":"full","fingerprint":"`+uinafTestFingerprint("full-key")+`","providers":["claude","codex","xai"]}
	]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	policy, err := loadUinafClientProviderPolicy(inventory)
	if err != nil {
		t.Fatal(err)
	}
	previous := uinafClientProviderPolicy
	uinafClientProviderPolicy = policy
	t.Cleanup(func() { uinafClientProviderPolicy = previous })
}

func TestUinafClientProvidersRejectUnlistedProviders(t *testing.T) {
	UseUinafClientProvidersForTest(t)
	handler := NewBaseAPIHandlers(&sdkconfig.SDKConfig{}, coreauth.NewManager(nil, nil, nil))
	execute := map[string]func(context.Context, string) *interfaces.ErrorMessage{
		"execute": func(ctx context.Context, model string) *interfaces.ErrorMessage {
			_, _, errMsg := handler.ExecuteWithAuthManager(ctx, "openai", model, []byte(`{}`), "")
			return errMsg
		},
		"stream": func(ctx context.Context, model string) *interfaces.ErrorMessage {
			_, _, errs := handler.ExecuteStreamWithAuthManager(ctx, "openai", model, []byte(`{}`), "")
			return <-errs
		},
		"count": func(ctx context.Context, model string) *interfaces.ErrorMessage {
			_, _, errMsg := handler.ExecuteCountWithAuthManager(ctx, "claude", model, []byte(`{}`), "")
			return errMsg
		},
	}

	for _, tt := range []struct {
		key, model string
		rejected   bool
	}{
		{"restricted-key", "uinaf-claude-model", true},
		{"restricted-key", "uinaf-codex-model", false},
		{"restricted-key", "auto", false},
		{"full-key", "uinaf-claude-model", false},
		{"full-key", "auto", false},
		{"unlisted-key", "uinaf-codex-model", true},
	} {
		for name, run := range execute {
			t.Run(name+"/"+tt.key+"/"+tt.model, func(t *testing.T) {
				c, _ := gin.CreateTestContext(httptest.NewRecorder())
				c.Request = httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil)
				c.Set("userApiKey", tt.key)
				errMsg := run(context.WithValue(context.Background(), "gin", c), tt.model)
				gotRejected := errMsg != nil && errMsg.StatusCode == http.StatusForbidden
				if gotRejected != tt.rejected {
					t.Fatalf("rejected = %v, want %v (error %+v)", gotRejected, tt.rejected, errMsg)
				}
				if gotRejected && !strings.Contains(errMsg.Error.Error(), `"code":"model_not_allowed"`) {
					t.Fatalf("body = %s", errMsg.Error.Error())
				}
			})
		}
	}
}

func TestUinafRetryPoolUsesClientProviders(t *testing.T) {
	UseUinafClientProvidersForTest(t)
	handler := NewBaseAPIHandlers(&sdkconfig.SDKConfig{}, coreauth.NewManager(nil, nil, nil))
	for _, tc := range []struct {
		key, model, wantModel, wantProvider string
	}{
		{"restricted-key", "auto(high)", "uinaf-codex-model(high)", "codex"},
		{"full-key", "auto", "uinaf-claude-model", "claude"},
		{"restricted-key", "uinaf-claude-model", "", ""},
		{"unlisted-key", "uinaf-codex-model", "", ""},
	} {
		t.Run(tc.key+"/"+tc.model, func(t *testing.T) {
			c, _ := gin.CreateTestContext(httptest.NewRecorder())
			c.Request = httptest.NewRequest(http.MethodPost, "/v1/responses", nil)
			c.Set("userApiKey", tc.key)
			ctx := context.WithValue(t.Context(), "gin", c)
			target, ok := handler.ResolveExecutionPoolTarget(ctx, "openai-response", tc.model, []byte(`{}`))
			if ok != (tc.wantProvider != "") || target.Model != tc.wantModel ||
				(ok && !slices.Equal(target.Providers, []string{tc.wantProvider})) {
				t.Fatalf("pool = (%v, %q, %v), want model %q provider %q", ok, target.Model, target.Providers, tc.wantModel, tc.wantProvider)
			}
		})
	}
}

func TestUinafStreamRetryStaysInClientPool(t *testing.T) {
	UseUinafClientProvidersForTest(t)
	manager := coreauth.NewManager(nil, nil, nil)
	allowed := &failOnceStreamExecutor{}
	other := &bootstrapStreamExecutor{stream: func(context.Context, int) (*coreexecutor.StreamResult, error) {
		return nil, &coreauth.Error{Message: "unexpected provider"}
	}}
	manager.RegisterExecutor(allowed)
	manager.RegisterExecutor(other)
	const model = "uinaf-shared-model"
	register := func(id, provider string) {
		t.Helper()
		if _, err := manager.Register(t.Context(), &coreauth.Auth{ID: id, Provider: provider, Status: coreauth.StatusActive}); err != nil {
			t.Fatal(err)
		}
		registry.GetGlobalRegistry().RegisterClient(id, provider, []*registry.ModelInfo{{ID: model}})
		t.Cleanup(func() { registry.GetGlobalRegistry().UnregisterClient(id) })
	}
	register("primary", allowed.Identifier())
	register("other", other.Identifier())
	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	c.Request = httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil)
	c.Set("userApiKey", "restricted-key")
	ctx := context.WithValue(t.Context(), "gin", c)
	handler := NewBaseAPIHandlers(&sdkconfig.SDKConfig{Streaming: sdkconfig.StreamingConfig{BootstrapRetries: 1}}, manager)
	body := []byte(`{"model":"uinaf-shared-model"}`)
	if handler.HasAlternativeExecutionTarget(ctx, "openai", model, body, "primary") {
		t.Fatal("a different provider counted as a retry target")
	}
	register("second", allowed.Identifier())
	if !handler.HasAlternativeExecutionTarget(ctx, "openai", model, body, "primary") {
		t.Fatal("missing eligible retry target")
	}
	data, _, errs := handler.ExecuteStreamWithAuthManager(ctx, "openai", model, body, "")
	if data == nil {
		t.Fatalf("stream failed: %v", <-errs)
	}
	var output strings.Builder
	for chunk := range data {
		output.Write(chunk)
	}
	for msg := range errs {
		if msg != nil {
			t.Fatalf("stream error: %v", msg)
		}
	}
	if output.String() != "ok" || allowed.Calls() != 2 || other.Calls() != 0 {
		t.Fatalf("output %q, allowed calls %d, other calls %d", output.String(), allowed.Calls(), other.Calls())
	}
}

func TestUinafClientProvidersRejectInvalidInventory(t *testing.T) {
	for name, body := range map[string]string{
		"no clients":            `{"clients":[]}`,
		"no providers":          `{"clients":[{"name":"a","fingerprint":"0123456789abcdef","providers":[]}]}`,
		"bad fingerprint":       `{"clients":[{"name":"a","fingerprint":"0123","providers":["codex"]}]}`,
		"duplicate fingerprint": `{"clients":[{"fingerprint":"0123456789abcdef","providers":["codex"]},{"fingerprint":"0123456789abcdef","providers":["codex"]}]}`,
	} {
		t.Run(name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "clients.json")
			if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
				t.Fatal(err)
			}
			if _, err := loadUinafClientProviderPolicy(path); err == nil {
				t.Fatal("expected an error")
			}
		})
	}
}
