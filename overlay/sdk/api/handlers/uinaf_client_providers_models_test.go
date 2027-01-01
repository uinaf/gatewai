package handlers_test

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/MoeForge/moego/ojson"
	"github.com/gin-gonic/gin"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/api/handlers"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/api/handlers/claude"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/api/handlers/gemini"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/api/handlers/openai"
	coreauth "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/auth"
	sdkconfig "github.com/router-for-me/CLIProxyAPI/v8/sdk/config"
)

func TestUinafClientProvidersFilterModelLists(t *testing.T) {
	gin.SetMode(gin.TestMode)
	handlers.UseUinafClientProvidersForTest(t)

	base := handlers.NewBaseAPIHandlers(&sdkconfig.SDKConfig{}, coreauth.NewManager(nil, nil, nil))
	openaiHandler := openai.NewOpenAIAPIHandler(base)
	claudeHandler := claude.NewClaudeCodeAPIHandler(base)
	geminiHandler := gemini.NewGeminiAPIHandler(base)
	router := gin.New()
	router.Use(func(c *gin.Context) { c.Set("userApiKey", c.GetHeader("X-Test-Key")) })
	router.GET("/v1/models", openaiHandler.OpenAIModels)
	router.GET("/anthropic/v1/models", claudeHandler.ClaudeModels)
	router.GET("/v1beta/models", geminiHandler.GeminiModels)
	router.GET("/v1beta/models/*action", geminiHandler.GeminiGetHandler)

	list := func(t *testing.T, key, path, ids string) map[string]bool {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.Header.Set("X-Test-Key", key)
		recorder := httptest.NewRecorder()
		router.ServeHTTP(recorder, req)
		if recorder.Code != http.StatusOK {
			t.Fatalf("%s status = %d, body = %s", path, recorder.Code, recorder.Body.String())
		}
		seen := map[string]bool{}
		for _, id := range ojson.GetBytes(recorder.Body.Bytes(), ids).Array() {
			seen[id.String()] = true
		}
		return seen
	}

	for _, tt := range []struct{ name, path, ids, codexID, claudeID string }{
		{"openai", "/v1/models", "data.#.id", "uinaf-codex-model", "uinaf-claude-model"},
		{"codex client", "/v1/models?client_version=0.200.0", "models.#.slug", "uinaf-codex-model", "uinaf-claude-model"},
		{"anthropic", "/anthropic/v1/models", "data.#.display_name", "uinaf-codex-model", "uinaf-claude-model"},
		{"gemini", "/v1beta/models", "models.#.name", "models/uinaf-codex-model", "models/uinaf-claude-model"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			for key, wantClaude := range map[string]bool{"restricted-key": false, "full-key": true} {
				seen := list(t, key, tt.path, tt.ids)
				if !seen[tt.codexID] || seen[tt.claudeID] != wantClaude {
					t.Errorf("%s sees codex %v, claude %v; want true, %v", key, seen[tt.codexID], seen[tt.claudeID], wantClaude)
				}
			}
			if seen := list(t, "unlisted-key", tt.path, tt.ids); seen[tt.codexID] || seen[tt.claudeID] {
				t.Errorf("unlisted-key sees %v", seen)
			}
		})
	}

	t.Run("gemini get", func(t *testing.T) {
		for key, want := range map[string]int{"restricted-key": http.StatusNotFound, "full-key": http.StatusOK} {
			req := httptest.NewRequest(http.MethodGet, "/v1beta/models/uinaf-claude-model", nil)
			req.Header.Set("X-Test-Key", key)
			recorder := httptest.NewRecorder()
			router.ServeHTTP(recorder, req)
			if recorder.Code != want {
				t.Errorf("%s status = %d, want %d", key, recorder.Code, want)
			}
		}
	})
}
