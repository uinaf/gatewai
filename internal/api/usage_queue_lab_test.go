package api

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"

	"github.com/MoeForge/moego/json"
	"github.com/gin-gonic/gin"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/api/handlers/management"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/config"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/redisqueue"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/usage"
)

// Run the lab with go test ./internal/api -run '^TestV8UsageQueue$' -count=1.
// For five local samples, prefix with GATEWAI_QUEUE_BENCH=1 and use -v -count=5.
func TestV8UsageQueue(t *testing.T) {
	// The durable publisher binds its database during package initialization.
	benchmark := os.Getenv("GATEWAI_QUEUE_BENCH") == "1"
	if os.Getenv("GATEWAI_QUEUE_CHILD") != "1" {
		executable, err := os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		cmd := exec.CommandContext(t.Context(), executable, "-test.run=^TestV8UsageQueue$", "-test.v")
		cmd.Dir = t.TempDir()
		cmd.Env = []string{
			"GATEWAI_QUEUE_CHILD=1",
			"GATEWAI_USAGE_DB=usage.db",
			"MANAGEMENT_PASSWORD=synthetic",
			"GATEWAI_QUEUE_BENCH=" + os.Getenv("GATEWAI_QUEUE_BENCH"),
		}
		// A test binary writes its counters to -test.gocoverdir.
		if dir := os.Getenv("GOCOVERDIR"); dir != "" && testing.CoverMode() != "" {
			absolute, err := filepath.Abs(dir)
			if err != nil {
				t.Fatal(err)
			}
			cmd.Args = append(cmd.Args, "-test.gocoverdir="+absolute)
		}
		output, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("queue lab: %v\n%s", err, output)
		}
		t.Logf("%s", output)
		return
	}

	gin.SetMode(gin.TestMode)
	cfg := &config.Config{}
	s := &Server{cfg: cfg, engine: gin.New(), mgmt: management.NewHandler(cfg, "config.yaml", nil)}
	s.managementRoutesEnabled.Store(true)
	s.registerManagementRoutes()
	redisqueue.SetEnabled(true)
	redisqueue.SetUsageStatisticsEnabled(true)
	size := 2
	if benchmark {
		size = 500
	}
	for range size {
		usage.PublishRecord(t.Context(), usage.Record{Provider: "example", Model: "test", APIKey: "fixture"})
	}

	const queue = "/v8/management/observability/usage/queue"
	get := func(auth bool) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodGet, queue+"?count=500", nil)
		r.RemoteAddr = "127.0.0.1:1234"
		r.Header.Set("X-Gatewai-Delivery", "1")
		if auth {
			r.Header.Set("Authorization", "Bearer synthetic")
		}
		w := httptest.NewRecorder()
		s.engine.ServeHTTP(w, r)
		return w
	}
	if w := get(false); w.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated GET %s: got %d, want 401", queue, w.Code)
	}
	idsOf := func(w *httptest.ResponseRecorder) []string {
		if w.Code != http.StatusOK {
			t.Fatalf("GET %s: got %d, want 200", queue, w.Code)
		}
		var batch struct {
			StorageError bool `json:"storage_error"`
			Records      []struct {
				ID string `json:"request_id"`
			} `json:"records"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &batch); err != nil {
			t.Fatal(err)
		}
		if batch.StorageError || len(batch.Records) != size {
			t.Fatalf("storage_error=%t, got %d records, want %d", batch.StorageError, len(batch.Records), size)
		}
		ids := make([]string, 0, size)
		seen := make(map[string]bool, size)
		for _, record := range batch.Records {
			if record.ID == "" || seen[record.ID] {
				t.Fatal("missing or duplicate request ID")
			}
			seen[record.ID] = true
			ids = append(ids, record.ID)
		}
		return ids
	}
	first := idsOf(get(true))
	replay := get(true)
	if !slices.Equal(first, idsOf(replay)) {
		t.Fatal("replay changed request IDs")
	}
	if benchmark {
		want := replay.Body.Bytes()
		result := testing.Benchmark(func(b *testing.B) {
			for b.Loop() {
				if w := get(true); w.Code != http.StatusOK || !bytes.Equal(w.Body.Bytes(), want) {
					b.Fatal("batch changed")
				}
			}
		})
		if result.N == 0 {
			t.Fatal("benchmark failed to replay the fixed batch")
		}
		t.Logf("V8UsageQueue500 %s", result)
	}
}
