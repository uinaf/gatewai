package handlers

import (
	"net/http"
	"testing"

	"github.com/router-for-me/CLIProxyAPI/v8/internal/registry"
	coreauth "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/auth"
)

func TestModelsNotLoadedError_CatalogModelIsRetryable(t *testing.T) {
	claudeModels := registry.GetStaticModelDefinitionsByChannel("claude")
	if len(claudeModels) == 0 {
		t.Fatal("embedded catalog has no claude models")
	}
	model := claudeModels[0].ID

	for _, requested := range []string{model, "claude/" + model} {
		errMsg := modelsNotLoadedError(requested)
		if errMsg == nil || errMsg.Error == nil {
			t.Fatalf("%s: expected an error before models load", requested)
		}
		if errMsg.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("%s: status = %d, want %d", requested, errMsg.StatusCode, http.StatusServiceUnavailable)
		}
		if got := coreauth.SafeResponseHeaders(errMsg.Error).Get("Retry-After"); got == "" {
			t.Fatalf("%s: missing Retry-After header", requested)
		}
	}
}

func TestModelsNotLoadedError_UnknownModelFallsThrough(t *testing.T) {
	if errMsg := modelsNotLoadedError("unroutable-model"); errMsg != nil {
		t.Fatalf("unknown model got %d, want the 400 path", errMsg.StatusCode)
	}
}
