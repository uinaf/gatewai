package openai

import (
	"github.com/gin-gonic/gin"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/registry"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/api/handlers"
)

// uinafScopeCodexPicker drops picker entries owned by other coding-agent
// vendors. Hidden entries are image and video tools and stay.
func uinafScopeCodexPicker(response map[string]any, models []map[string]any) map[string]any {
	owners := make(map[string]string, len(models))
	for _, model := range models {
		id, _ := model["id"].(string)
		owners[id], _ = model["owned_by"].(string)
	}
	entries, ok := response["models"].([]map[string]any)
	if !ok {
		return response
	}
	kept := make([]map[string]any, 0, len(entries))
	for _, entry := range entries {
		slug, _ := entry["slug"].(string)
		if visibility, _ := entry["visibility"].(string); visibility == "hide" || registry.UinafVisibleTo("openai", owners[slug]) {
			kept = append(kept, entry)
		}
	}
	response["models"] = kept
	return response
}

func uinafFilteredClientModels(c *gin.Context, catalog map[string]any) map[string]any {
	if entries, ok := catalog["models"].([]map[string]any); ok {
		catalog["models"] = handlers.UinafFilterModels(c, entries, "slug")
	}
	return catalog
}
