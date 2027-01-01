package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/router-for-me/CLIProxyAPI/v8/internal/registry"
)

func TestUinafClientModelListsHideOtherVendors(t *testing.T) {
	modelRegistry := registry.GetGlobalRegistry()
	clientID := "uinaf-client-model-lists"
	modelRegistry.RegisterClient(clientID, "openai", []*registry.ModelInfo{
		{ID: "uinaf-openai", Object: "model", OwnedBy: "openai", Type: "openai"},
		{ID: "uinaf-anthropic", Object: "model", OwnedBy: "anthropic", Type: "openai"},
		{ID: "uinaf-xai", Object: "model", OwnedBy: "xai", Type: "openai"},
		{ID: "uinaf-custom", Object: "model", OwnedBy: "custom", Type: "openai"},
	})
	t.Cleanup(func() { modelRegistry.UnregisterClient(clientID) })

	server := newTestServer(t)
	for _, tt := range []struct {
		name, path, userAgent, listKey, idKey string
		want                                  map[string]bool
	}{
		{"codex", "/v1/models?client_version=0.200.0", "codex_cli_rs/0.200.0", "models", "slug",
			map[string]bool{"uinaf-openai": true, "uinaf-anthropic": false, "uinaf-xai": false, "uinaf-custom": true}},
		{"grok", "/v1/models", "grok-shell/0.2.119", "data", "id",
			map[string]bool{"uinaf-openai": false, "uinaf-anthropic": false, "uinaf-xai": true, "uinaf-custom": true}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, tt.path, nil)
			req.Header.Set("Authorization", "Bearer test-key")
			req.Header.Set("User-Agent", tt.userAgent)
			recorder := httptest.NewRecorder()
			server.engine.ServeHTTP(recorder, req)
			if recorder.Code != http.StatusOK {
				t.Fatalf("status = %d, body = %s", recorder.Code, recorder.Body.String())
			}
			var body map[string]json.RawMessage
			if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
				t.Fatalf("decode: %v; body=%s", err, recorder.Body.String())
			}
			var entries []map[string]any
			if err := json.Unmarshal(body[tt.listKey], &entries); err != nil {
				t.Fatalf("decode %s: %v", tt.listKey, err)
			}
			seen := map[string]bool{}
			for _, model := range entries {
				id, _ := model[tt.idKey].(string)
				seen[id] = true
			}
			for id, want := range tt.want {
				if seen[id] != want {
					t.Errorf("%s listed = %v, want %v", id, seen[id], want)
				}
			}
		})
	}
}
