package registry

import (
	"context"
	"errors"
	"os"
	"path/filepath"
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

func enableUinafEmbedOnlyCatalogs(t *testing.T) {
	t.Helper()
	SetUinafEmbedOnlyCatalogs(true)
	t.Cleanup(func() { SetUinafEmbedOnlyCatalogs(false) })
}

func TestUinafDefaultCatalogSourceIsEmbedded(t *testing.T) {
	enableUinafEmbedOnlyCatalogs(t)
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

func TestUinafCatalogSourceSwitch(t *testing.T) {
	SetUinafEmbedOnlyCatalogs(false)
	t.Cleanup(func() { SetUinafEmbedOnlyCatalogs(false) })
	if got := uinafCatalogSource(""); got != "" {
		t.Fatalf("disabled default source = %q, want empty", got)
	}
	SetUinafEmbedOnlyCatalogs(true)
	if got := uinafCatalogSource(""); got != embeddedCatalogSource {
		t.Fatalf("enabled default source = %q, want %q", got, embeddedCatalogSource)
	}
	const custom = "https://example.com/models.json"
	if got := uinafCatalogSource(custom); got != custom {
		t.Fatalf("explicit source = %q, want %q", got, custom)
	}
}

func TestUinafOnDemandCatalogSources(t *testing.T) {
	enableUinafEmbedOnlyCatalogs(t)
	dir := t.TempDir()
	write := func(name, data string) string {
		t.Helper()
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
		return path
	}
	invalid := write("invalid", "bad")
	fallback := write("fallback", "default")
	custom := write("custom", "custom")
	defaults := []string{invalid, fallback}
	var published string
	u := &catalogUpdater{
		fetchWithSource: catalogFetcherWithSource([]byte("embedded"), defaults, func(data []byte) error {
			if string(data) == "bad" {
				return errors.New("invalid catalog")
			}
			return nil
		}),
		publish: func(data []byte) ([]string, error) {
			published = string(data)
			return nil, nil
		},
	}
	// Before startup, an SDK refresh uses the caller's fallback policy.
	status, err := u.refreshOnDemand(t.Context(), "", defaults)
	if err != nil || !status.Refreshed || status.Source != fallback || published != "default" {
		t.Fatalf("default mirrors: %+v, %v, published %q", status, err, published)
	}
	status, err = u.refreshOnDemand(t.Context(), custom, defaults)
	if err != nil || !status.Refreshed || status.Source != custom || published != "custom" {
		t.Fatalf("custom source: %+v, %v, published %q", status, err, published)
	}
	status, err = u.refreshOnDemand(t.Context(), invalid, defaults)
	if err == nil || status.Source != invalid || status.Refreshed || published != "custom" {
		t.Fatalf("invalid override replaced the last good catalog: %+v, %v, published %q", status, err, published)
	}
	u.configure(t.Context(), "")
	status, err = u.refreshOnDemand(t.Context(), custom, defaults)
	if err != nil || !status.Skipped || status.Source != embeddedCatalogSource {
		t.Fatalf("active embedded updater: %+v, %v", status, err)
	}
}
