package main

import (
	"github.com/router-for-me/CLIProxyAPI/v8/internal/misc"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/registry"
)

func init() {
	misc.DisableAntigravityVersionFetch()
	registry.SetUinafEmbedOnlyCatalogs(true)
}
