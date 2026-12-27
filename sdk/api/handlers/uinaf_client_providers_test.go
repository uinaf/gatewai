package handlers

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/interfaces"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/registry"
	coreauth "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/auth"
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
