package handlers

import (
	"net/http"
	"time"

	"github.com/router-for-me/CLIProxyAPI/v8/internal/interfaces"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/registry"
	coreauth "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/auth"
)

const modelUnavailableRetryAfter = 5 * time.Second

// modelsNotLoadedError reports a catalog model requested while no credential has
// registered any model, as during startup. Retrying is correct there, so it is a 503
// with Retry-After; a catalog model missing once routes exist stays a 400 below.
func modelsNotLoadedError(model string) *interfaces.ErrorMessage {
	if registry.LookupStaticModelInfo(model) == nil && registry.LookupStaticModelInfo(routeModelBaseName(model)) == nil {
		return nil
	}
	return &interfaces.ErrorMessage{
		StatusCode: http.StatusServiceUnavailable,
		Error:      coreauth.NewModelUnavailableError("no credential serves model "+model+" yet", modelUnavailableRetryAfter),
	}
}

func uinafModelsNotLoadedError(providers []string, model string) *interfaces.ErrorMessage {
	if len(providers) == 0 && !registry.GetGlobalRegistry().HasModels() {
		return modelsNotLoadedError(model)
	}
	return nil
}
