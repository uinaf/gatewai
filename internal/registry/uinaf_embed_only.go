package registry

// uinaf: the three catalogs under models/ are generated at image build time
// from uinaf/gatewai models/ (upstream catalog plus overlay). Upstream's default
// source refreshes them with router-for-me's copy, so the default source is the
// embedded catalog, as with --local-model but whatever the launch command. An
// explicit models.* source still applies.
const uinafEmbedOnlyCatalogs = true
