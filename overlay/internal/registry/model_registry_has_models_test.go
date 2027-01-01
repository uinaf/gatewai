package registry

import "testing"

func TestModelRegistryHasModelsTracksRegisteredClients(t *testing.T) {
	r := newTestModelRegistry()
	if r.HasModels() {
		t.Fatal("empty registry reports models")
	}
	r.RegisterClient("client-a", "claude", []*ModelInfo{{ID: "model-a"}})
	if !r.HasModels() {
		t.Fatal("registry with a client reports no models")
	}
	r.UnregisterClient("client-a")
	if r.HasModels() {
		t.Fatal("registry reports models after its only client unregistered")
	}
}
