package registry

import "sync/atomic"

// uinaf: the three catalogs under models/ are generated at image build time
// from uinaf/gatewai models/ (upstream catalog plus overlay). Upstream's default
// source refreshes them with router-for-me's copy, so the server enables this
// switch at startup to use the embedded catalog, as with --local-model but
// whatever the launch command. An explicit models.* source still applies.
var uinafEmbedOnlyCatalogs atomic.Bool

// SetUinafEmbedOnlyCatalogs makes an empty catalog source use the embedded catalog.
func SetUinafEmbedOnlyCatalogs(enabled bool) {
	uinafEmbedOnlyCatalogs.Store(enabled)
}

// UinafEmbedOnlyCatalogs reports whether an empty catalog source uses the embedded catalog.
func UinafEmbedOnlyCatalogs() bool {
	return uinafEmbedOnlyCatalogs.Load()
}

func uinafCatalogSource(source string) string {
	if uinafEmbedOnlyCatalogs.Load() && source == "" {
		return embeddedCatalogSource
	}
	return source
}
