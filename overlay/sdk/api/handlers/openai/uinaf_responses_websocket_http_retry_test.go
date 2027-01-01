package openai

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/MoeForge/moego/ojson"
	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/config"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/registry"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/runtime/executor"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/api/handlers"
	coreauth "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/auth"
	coreexecutor "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/executor"
	sdkconfig "github.com/router-for-me/CLIProxyAPI/v8/sdk/config"
)

func dialUinafResponsesWebsocket(t *testing.T, cfg *sdkconfig.SDKConfig, exec coreauth.ProviderExecutor, attributes map[string]string) (*websocket.Conn, <-chan struct{}) {
	t.Helper()
	gin.SetMode(gin.TestMode)
	manager := coreauth.NewManager(nil, nil, nil)
	manager.RegisterExecutor(exec)
	auth := &coreauth.Auth{ID: "auth-uinaf-1009", Provider: exec.Identifier(), Status: coreauth.StatusActive, Attributes: attributes}
	if _, err := manager.Register(context.Background(), auth); err != nil {
		t.Fatalf("Register auth: %v", err)
	}
	registry.GetGlobalRegistry().RegisterClient(auth.ID, auth.Provider, []*registry.ModelInfo{{ID: "uinaf-1009-model"}})
	t.Cleanup(func() { registry.GetGlobalRegistry().UnregisterClient(auth.ID) })

	h := NewOpenAIResponsesAPIHandler(handlers.NewBaseAPIHandlers(cfg, manager))
	router := gin.New()
	done := make(chan struct{})
	router.GET("/v1/responses/ws", func(c *gin.Context) {
		defer close(done)
		h.ResponsesWebsocket(c)
	})
	gateway := httptest.NewServer(router)
	t.Cleanup(gateway.Close)
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(gateway.URL, "http")+"/v1/responses/ws", nil)
	if err != nil {
		t.Fatalf("dial websocket: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return conn, done
}

func writeAndReadUinafWebsocket(t *testing.T, conn *websocket.Conn, request string) ([]byte, error) {
	t.Helper()
	if err := conn.WriteMessage(websocket.TextMessage, []byte(request)); err != nil {
		t.Fatalf("write websocket message: %v", err)
	}
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	_, message, err := conn.ReadMessage()
	return message, err
}

// uinafCodexUpstream plays chatgpt.com for the real Codex executor: it closes
// every upstream websocket with 1009 and answers HTTP posts over SSE.
type uinafCodexUpstream struct {
	mu         sync.Mutex
	websockets int
	posts      [][]byte
}

func (u *uinafCodexUpstream) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if websocket.IsWebSocketUpgrade(r) {
		conn, err := (&websocket.Upgrader{}).Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer func() { _ = conn.Close() }()
		if _, _, err = conn.ReadMessage(); err != nil {
			return
		}
		u.mu.Lock()
		u.websockets++
		u.mu.Unlock()
		_ = conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseMessageTooBig, "message too big"), time.Now().Add(time.Second))
		return
	}
	body, _ := io.ReadAll(r.Body)
	u.mu.Lock()
	u.posts = append(u.posts, body)
	n := len(u.posts)
	u.mu.Unlock()
	w.Header().Set("Content-Type", "text/event-stream")
	_, _ = fmt.Fprintf(w, "data: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_http_%d\",\"output\":[{\"type\":\"message\",\"id\":\"msg_http_%d\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"ok\"}]}],\"usage\":{\"input_tokens\":1,\"output_tokens\":1,\"total_tokens\":2}}}\n\n", n, n)
}

func TestUinafResponsesWebsocketRetriesCodex1009OverHTTPUpstream(t *testing.T) {
	upstream := &uinafCodexUpstream{}
	server := httptest.NewServer(upstream)
	t.Cleanup(server.Close)
	conn, _ := dialUinafResponsesWebsocket(t, &sdkconfig.SDKConfig{}, executor.NewCodexAutoExecutor(&config.Config{}),
		map[string]string{"base_url": server.URL, "api_key": "test", "websockets": "true"})

	first, err := writeAndReadUinafWebsocket(t, conn, `{"type":"response.create","model":"uinaf-1009-model","input":[{"type":"message","role":"user","content":"first"}]}`)
	if err != nil {
		t.Fatalf("first turn: %v", err)
	}
	if got := ojson.GetBytes(first, "response.id").String(); got != "resp_http_1" {
		t.Fatalf("first turn = %s, want resp_http_1", first)
	}
	second, err := writeAndReadUinafWebsocket(t, conn, `{"type":"response.create","previous_response_id":"resp_http_1","input":[{"type":"message","role":"user","content":"second"}]}`)
	if err != nil {
		t.Fatalf("second turn: %v", err)
	}
	if got := ojson.GetBytes(second, "response.id").String(); got != "resp_http_2" {
		t.Fatalf("second turn = %s, want resp_http_2", second)
	}

	upstream.mu.Lock()
	defer upstream.mu.Unlock()
	if upstream.websockets != 1 || len(upstream.posts) != 2 {
		t.Fatalf("upstream saw %d websocket messages and %d posts, want 1 and 2", upstream.websockets, len(upstream.posts))
	}
	for _, want := range []string{`"first"`, `"msg_http_1"`, `"second"`} {
		if !bytes.Contains(upstream.posts[1], []byte(want)) {
			t.Fatalf("second post lacks %s: %s", want, upstream.posts[1])
		}
	}
}

// uinafMessageTooBigExecutor fails the listed calls as the Codex executor
// reports an upstream 1009, and records which calls asked for the HTTP upstream.
type uinafMessageTooBigExecutor struct {
	mu       sync.Mutex
	provider string
	tooBig   map[int]bool
	http     []bool
}

func (e *uinafMessageTooBigExecutor) Identifier() string { return e.provider }

func (e *uinafMessageTooBigExecutor) ExecuteStream(ctx context.Context, _ *coreauth.Auth, _ coreexecutor.Request, _ coreexecutor.Options) (*coreexecutor.StreamResult, error) {
	e.mu.Lock()
	e.http = append(e.http, coreexecutor.UinafHTTPUpstream(ctx))
	call := len(e.http)
	e.mu.Unlock()

	chunks := make(chan coreexecutor.StreamChunk, 1)
	if e.tooBig[call] {
		chunks <- coreexecutor.StreamChunk{Err: websocketPinnedFailoverStatusError{
			status: http.StatusRequestEntityTooLarge,
			msg:    `{"error":{"message":"upstream websocket message too big","type":"invalid_request_error","code":"message_too_big"}}`,
		}}
	} else {
		chunks <- coreexecutor.StreamChunk{Payload: []byte(fmt.Sprintf(`{"type":"response.completed","response":{"id":"resp-%d","output":[{"type":"message","id":"out-%d"}]}}`, call, call))}
	}
	close(chunks)
	return &coreexecutor.StreamResult{Chunks: chunks}, nil
}

func (e *uinafMessageTooBigExecutor) Execute(context.Context, *coreauth.Auth, coreexecutor.Request, coreexecutor.Options) (coreexecutor.Response, error) {
	return coreexecutor.Response{}, errors.New("not implemented")
}

func (e *uinafMessageTooBigExecutor) Refresh(_ context.Context, auth *coreauth.Auth) (*coreauth.Auth, error) {
	return auth, nil
}

func (e *uinafMessageTooBigExecutor) CountTokens(context.Context, *coreauth.Auth, coreexecutor.Request, coreexecutor.Options) (coreexecutor.Response, error) {
	return coreexecutor.Response{}, errors.New("not implemented")
}

func (e *uinafMessageTooBigExecutor) HttpRequest(context.Context, *coreauth.Auth, *http.Request) (*http.Response, error) {
	return nil, errors.New("not implemented")
}

func TestUinafResponsesWebsocketKeepsMessageTooBigCloseWithoutHTTPRetry(t *testing.T) {
	first := `{"type":"response.create","model":"uinaf-1009-model","input":[{"type":"message","role":"user","content":"first"}]}`
	continuation := `{"type":"response.create","previous_response_id":"resp-1","input":[{"type":"message","role":"user","content":"second"}]}`
	tests := []struct {
		name     string
		provider string
		steering bool
		tooBig   int
		turns    []string
		wantHTTP string
	}{
		{name: "codex continuation", provider: "codex", tooBig: 2, turns: []string{first, continuation}, wantHTTP: "[false false]"},
		{name: "codex duplex stream", provider: "codex", steering: true, tooBig: 1, turns: []string{first}, wantHTTP: "[false]"},
		{name: "xai", provider: "xai", tooBig: 1, turns: []string{first}, wantHTTP: "[false]"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			exec := &uinafMessageTooBigExecutor{provider: tc.provider, tooBig: map[int]bool{tc.tooBig: true}}
			conn, done := dialUinafResponsesWebsocket(t, &sdkconfig.SDKConfig{CodexResponseSteering: tc.steering}, exec, map[string]string{"websockets": "true"})

			var err error
			for i, turn := range tc.turns {
				if _, err = writeAndReadUinafWebsocket(t, conn, turn); i < len(tc.turns)-1 && err != nil {
					t.Fatalf("turn %d: %v", i+1, err)
				}
			}
			var closeErr *websocket.CloseError
			if !errors.As(err, &closeErr) || closeErr.Code != websocket.CloseMessageTooBig {
				t.Fatalf("oversized turn result = %v, want close 1009", err)
			}
			select {
			case <-done:
			case <-time.After(5 * time.Second):
				t.Fatal("websocket handler did not return after close 1009")
			}
			exec.mu.Lock()
			defer exec.mu.Unlock()
			if got := fmt.Sprint(exec.http); got != tc.wantHTTP {
				t.Fatalf("HTTP upstream per call = %s, want %s", got, tc.wantHTTP)
			}
		})
	}
}
