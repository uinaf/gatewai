//go:build latency

// Build ./cmd/server at each revision with the same toolchain and flags. Then run:
//
//	go test -tags latency -count=1 -v ./test/latency -args -baseline /absolute/base -candidate /absolute/new
//
// Add -durable to include synchronous usage delivery to a fresh database per
// child. Each turn must leave a committed record, checked outside the timers.
// Control: pass the baseline twice and add -delay=100ms. Both turn metrics
// should flag a slowdown; repeat without the delay to check host noise.
// Report both revisions, Go version and raw runs. Repeat flagged comparisons
// on an idle host before investigating. Timing never determines test success.
package latency

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/MoeForge/moego/ojson"
	"github.com/gorilla/websocket"
	bolt "go.etcd.io/bbolt"
)

var (
	baseline  = flag.String("baseline", "", "absolute baseline server path")
	candidate = flag.String("candidate", "", "absolute candidate server path")
	delay     = flag.Duration("delay", 0, "control: delay candidate upstream text")
	durable   = flag.Bool("durable", false, "enable and verify durable usage writes")
)

type sample struct {
	startup, firstText, completed time.Duration
}

func TestTurnLatency(t *testing.T) {
	if !filepath.IsAbs(*baseline) || !filepath.IsAbs(*candidate) || *delay < 0 {
		t.Fatal("provide absolute -baseline and -candidate paths and a nonnegative -delay")
	}
	t.Logf("baseline=%s candidate=%s candidate delay=%s", *baseline, *candidate, *delay)
	var base, next []sample
	for i := range 5 {
		for j := range 2 {
			if (i+j)%2 == 0 {
				base = append(base, measure(t, *baseline, 0))
				t.Logf("baseline  %d: %+v", i+1, base[i])
			} else {
				next = append(next, measure(t, *candidate, *delay))
				t.Logf("candidate %d: %+v", i+1, next[i])
			}
		}
	}
	report := func(name string, get func(sample) time.Duration) {
		median := func(runs []sample) time.Duration {
			var values []time.Duration
			for _, run := range runs {
				values = append(values, get(run))
			}
			slices.Sort(values)
			return values[len(values)/2]
		}
		a, b := median(base), median(next)
		note := ""
		if b*5 > a*6 {
			note = " (repeat to confirm >20% slowdown)"
		}
		t.Logf("%s median: %v -> %v (%+.1f%%)%s", name, a, b, 100*float64(b-a)/float64(a), note)
	}
	report("startup", func(s sample) time.Duration { return s.startup })
	report("first text", func(s sample) time.Duration { return s.firstText })
	report("completed", func(s sample) time.Duration { return s.completed })
}

const config = `config-version: 8
server: {host: 127.0.0.1, port: %d}
oauth: {auth-dir: ./auth}
access: {api-keys: [synthetic-client]}
management: {disable-control-panel: true, disable-auto-update-panel: true}
requests: {proxy-url: %q}
api-keys:
  codex:
    - name: synthetic
      base-url: %q
      proxy-url: direct
      models: [{name: gpt-5.4, alias: %s}]
      keys: [{api-key: synthetic-key}]
`

func measure(t *testing.T, binary string, lag time.Duration) sample {
	for range 3 {
		if s, collision := attempt(t, binary, lag); !collision {
			return s
		}
		t.Log("child reported a busy port; discarding attempt")
	}
	t.Fatal("could not bind a loopback port in three attempts")
	return sample{}
}

func attempt(t *testing.T, binary string, lag time.Duration) (sample, bool) {
	// Version checks use the global proxy even with embedded model catalogs.
	reject := httptest.NewServer(http.NotFoundHandler())
	defer reject.Close()
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		if calls.Add(1) != 1 || err != nil || r.Method != "POST" || r.URL.Path != "/responses" ||
			r.Header.Get("Authorization") != "Bearer synthetic-key" ||
			ojson.GetBytesNoCopy(body, "model").String() != "gpt-5.4" ||
			!bytes.Contains(body, []byte("synthetic-question")) {
			t.Errorf("unexpected upstream request: %s %s %s (%v)", r.Method, r.URL.Path, body, err)
			http.Error(w, "unexpected request", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		if _, err := io.WriteString(w, `data: {"type":"response.created","response":{"id":"resp_test","status":"in_progress"}}`+"\n\n"); err != nil {
			t.Error(err)
			return
		}
		w.(http.Flusher).Flush()
		if lag > 0 {
			<-time.After(lag)
		}
		if _, err := io.WriteString(w, `data: {"type":"response.output_text.delta","delta":"hello","item_id":"msg_test","output_index":0,"content_index":0}

data: {"type":"response.completed","response":{"id":"resp_test","status":"completed","output":[{"type":"message","id":"msg_test","role":"assistant","content":[{"type":"output_text","text":"hello"}]}]}}

`); err != nil {
			t.Error(err)
		}
	}))
	defer upstream.Close()

	dir := t.TempDir()
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := listener.Addr().(*net.TCPAddr)
	defer func() { _ = listener.Close() }()
	// Each child advertises its own alias so a competing listener cannot
	// accidentally pass readiness, even in a concurrent benchmark.
	model := "synthetic-" + strings.ToLower(rand.Text())
	cfg := fmt.Sprintf(config, addr.Port, reject.URL, upstream.URL, model)
	if *durable {
		cfg += "observability: {usage: {usage-statistics-enabled: true}}\n"
	}
	if err := os.WriteFile(filepath.Join(dir, "config.yaml"), []byte(cfg), 0600); err != nil {
		t.Fatal(err)
	}
	fingerprint := sha256.Sum256([]byte("synthetic-client"))
	policy := fmt.Sprintf(`{"clients":[{"fingerprint":"%x","providers":["codex"]}]}`, fingerprint[:8])
	if err := os.WriteFile(filepath.Join(dir, "providers.json"), []byte(policy), 0600); err != nil {
		t.Fatal(err)
	}
	// Bound the lifetime of the whole child, including a stalled turn.
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second+lag)
	defer cancel()
	cmd := exec.CommandContext(ctx, binary, "--config", "config.yaml", "--local-model")
	cmd.Dir = dir
	cmd.Env = []string{
		"HOME=" + dir, "TMPDIR=" + dir, "HTTP_PROXY=" + reject.URL, "HTTPS_PROXY=" + reject.URL,
		"GATEWAI_CLIENT_PROVIDERS=providers.json",
	}
	dbPath := filepath.Join(dir, "usage.db")
	if *durable {
		cmd.Env = append(cmd.Env, "MANAGEMENT_PASSWORD=synthetic", "GATEWAI_USAGE_DB="+dbPath)
	}
	var logs bytes.Buffer
	cmd.Stdout, cmd.Stderr = &logs, &logs
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	var exitErr error
	go func() {
		exitErr = cmd.Wait()
		close(done)
		cancel()
	}()
	defer func() {
		cancel()
		<-done
		if t.Failed() {
			t.Log(logs.String())
		}
	}()
	header := http.Header{"Authorization": {"Bearer synthetic-client"}}
	req, err := http.NewRequestWithContext(ctx, "GET", "http://"+addr.String()+"/v1/models", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header = header
	// Configured models register before listen. Retry only connection refusal;
	// an incomplete first listing is a readiness failure.
	client := &http.Client{
		Transport:     &http.Transport{},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	defer client.CloseIdleConnections()
	for {
		resp, err := client.Do(req)
		if errors.Is(err, syscall.ECONNREFUSED) && ctx.Err() == nil {
			select {
			case <-done:
			case <-time.After(time.Millisecond):
				continue
			}
		}
		var body []byte
		if err == nil {
			body, err = io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if err == nil && resp.StatusCode == 200 && ojson.GetBytesNoCopy(body, `data.#(id=="`+model+`")`).Exists() {
				break
			}
		}
		// The CLI accepts a port, not an inherited listener. A conflicting
		// process may answer before the child reports its bind failure.
		select {
		case <-done:
			if bytes.Contains(logs.Bytes(), []byte(addr.String()+": bind: address already in use")) {
				return sample{}, true
			}
			t.Fatalf("server exited before readiness: %v", exitErr)
		case <-time.After(2 * time.Second):
			t.Fatalf("model readiness: %s (%v)", body, err)
		}
	}
	s := sample{startup: time.Since(start)}
	conn, _, err := (&websocket.Dialer{}).DialContext(ctx, "ws://"+addr.String()+"/v1/responses", header)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	send := func(body string) {
		if err := conn.WriteMessage(websocket.TextMessage, []byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	read := func(want string) []byte {
		_, msg, err := conn.ReadMessage()
		if err != nil || ojson.GetBytesNoCopy(msg, "type").String() != want {
			t.Fatalf("expected %s, got %s (%v)", want, msg, err)
		}
		return msg
	}
	send(fmt.Sprintf(`{"type":"response.create","generate":false,"model":%q,"input":[]}`, model))
	read("response.created")
	id := ojson.GetBytesNoCopy(read("response.completed"), "response.id").String()
	if id == "" || calls.Load() != 0 {
		t.Fatal("expected local prewarm with a response ID")
	}
	request := fmt.Sprintf(`{"type":"response.create","model":%q,"previous_response_id":%q,"input":[{"role":"user","content":"synthetic-question"}]}`, model, id)
	turn := time.Now()
	send(request)
	read("response.created")
	delta := read("response.output_text.delta")
	s.firstText = time.Since(turn)
	result := read("response.completed")
	s.completed = time.Since(turn)
	if calls.Load() != 1 || ojson.GetBytesNoCopy(delta, "delta").String() != "hello" ||
		ojson.GetBytesNoCopy(result, "response.id").String() != "resp_test" ||
		ojson.GetBytesNoCopy(result, "response.status").String() != "completed" {
		t.Fatalf("invalid turn: calls=%d delta=%s result=%s", calls.Load(), delta, result)
	}
	if *durable {
		// Release the child's exclusive database lock before checking the write.
		cancel()
		<-done
		verifyUsage(t, dbPath, fmt.Sprintf("%x", fingerprint))
	}
	return s, false
}

func verifyUsage(t *testing.T, path, clientHash string) {
	t.Helper()
	db, err := bolt.Open(path, 0600, &bolt.Options{ReadOnly: true, Timeout: time.Second})
	if err != nil {
		t.Fatalf("open durable usage database: %v", err)
	}
	defer func() {
		if err := db.Close(); err != nil {
			t.Error(err)
		}
	}()
	if err := db.View(func(tx *bolt.Tx) error {
		b := tx.Bucket([]byte("pending"))
		if b == nil || b.Stats().KeyN != 1 {
			return errors.New("expected one pending usage record")
		}
		_, record := b.Cursor().First()
		if ojson.GetBytesNoCopy(record, "client_hash").String() != clientHash ||
			ojson.GetBytesNoCopy(record, "provider").String() != "codex" {
			return errors.New("pending usage does not match the synthetic Codex client")
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	t.Log("verified one durable usage record")
}
