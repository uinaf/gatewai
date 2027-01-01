package api

import (
	"github.com/gin-gonic/gin"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/registry"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/api/handlers"
)

func uinafVisibleGrokModelInfos(c *gin.Context) []*registry.ModelInfo {
	infos := make([]*registry.ModelInfo, 0)
	for _, info := range registry.GetGlobalRegistry().GetAvailableModelInfos() {
		if info != nil && registry.UinafVisibleTo("xai", info.OwnedBy) && handlers.UinafKeyAllowsModel(c, info.ID) {
			infos = append(infos, info)
		}
	}
	return infos
}
