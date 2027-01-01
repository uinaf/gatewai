package main

import (
	"testing"

	"github.com/router-for-me/CLIProxyAPI/v8/internal/registry"
)

func TestUinafMainInitEnablesEmbedOnlyCatalogs(t *testing.T) {
	if !registry.UinafEmbedOnlyCatalogs() {
		t.Fatal("embed-only catalogs are not enabled by package init")
	}
}
