package registry

// uinaf: Codex and Grok Shell hide the other coding-agent vendors' models.
// Custom, compatibility, and Devin models stay visible, as upstream expects.
var uinafHiddenOwners = map[string]map[string]bool{
	"openai": {"anthropic": true, "xai": true},
	"xai":    {"anthropic": true, "openai": true},
}

// UinafVisibleTo reports whether a model owned by ownedBy belongs in the model
// list of a client built by vendor.
func UinafVisibleTo(vendor, ownedBy string) bool {
	return !uinafHiddenOwners[vendor][ownedBy]
}
