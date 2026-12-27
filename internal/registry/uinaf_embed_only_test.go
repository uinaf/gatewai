package registry

import (
	"context"
	"errors"
	"testing"
	"time"
)

// uinaf: with remote refresh disabled, an invalid embedded catalog would leave
// the gateway without models, so the build fails instead of logging a warning.
func TestUinafEmbeddedCatalogsAreValid(t *testing.T) {
	if _, err := publishCatalogBytes(embeddedModelsJSON); err != nil {
		t.Fatal(err)
	}
	if _, err := loadDevinModelsFromBytes(embeddedDevinModelsJSON, "embed"); err != nil {
		t.Fatal(err)
	}
	if _, err := loadCodexClientModelsFromBytes(embeddedCodexClientModelsJSON, "embed"); err != nil {
		t.Fatal(err)
	}
}

func TestUinafDefaultCatalogSourceIsEmbedded(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	fetched := make(chan string, 1)
	u := &catalogUpdater{
		fetch: func(_ context.Context, source string) ([]byte, error) {
			fetched <- source
			return nil, errors.New("not published")
		},
		publish: func([]byte) ([]string, error) { return nil, nil },
	}
	u.configure(ctx, "")
	select {
	case source := <-fetched:
		if source != embeddedCatalogSource {
			t.Fatalf("default catalog source %q, want %q", source, embeddedCatalogSource)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("catalog updater did not start")
	}
}
