package auth

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/router-for-me/CLIProxyAPI/v8/internal/registry"
	cliproxyexecutor "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/executor"
	coreusage "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/usage"
)

type taggedStreamFailure struct {
	customStatusError
}

func (taggedStreamFailure) ErrorCode() string { return ErrorCodeTransientTransport }

type markedAIStudioFailure struct{ taggedStreamFailure }

func (markedAIStudioFailure) IsAIStudioMalformedFunctionCall() bool { return true }

func TestCanceledStreamAIStudioMalformedFunctionCall(t *testing.T) {
	const payload = `{"type":"error","error":{"type":"api_error","message":"Gemini response finished with MALFORMED_FUNCTION_CALL"}}`
	tagged := taggedStreamFailure{customStatusError{code: http.StatusBadGateway, msg: payload}}
	marked := markedAIStudioFailure{tagged}
	reworded := markedAIStudioFailure{taggedStreamFailure{customStatusError{code: 502, msg: "different wording"}}}
	t.Run("canceled bootstrap", func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		hook := &deliveryReconcileResultHook{results: make(chan Result, 2)}
		manager := NewManager(nil, nil, hook)
		auth := &Auth{ID: "canceled-aistudio-bootstrap", Provider: "aistudio", Status: StatusActive}
		registry.GetGlobalRegistry().RegisterClient(auth.ID, auth.Provider, []*registry.ModelInfo{{ID: "bootstrap-model"}})
		t.Cleanup(func() { registry.GetGlobalRegistry().UnregisterClient(auth.ID) })
		if _, err := manager.Register(ctx, auth); err != nil {
			t.Fatal(err)
		}
		manager.RegisterExecutor(&customStreamMockExecutor{
			identifier: auth.Provider,
			streamFn: func(context.Context, *Auth, cliproxyexecutor.Request, cliproxyexecutor.Options) (*cliproxyexecutor.StreamResult, error) {
				chunks := make(chan cliproxyexecutor.StreamChunk, 2)
				chunks <- cliproxyexecutor.StreamChunk{Err: marked}
				chunks <- cliproxyexecutor.StreamChunk{Err: marked}
				close(chunks)
				cancel()
				return &cliproxyexecutor.StreamResult{Chunks: chunks}, nil
			},
		})
		_, err := manager.ExecuteStream(ctx, []string{auth.Provider}, cliproxyexecutor.Request{Model: "bootstrap-model"}, cliproxyexecutor.Options{Stream: true})
		if !errors.Is(err, context.Canceled) || len(hook.results) != 0 {
			t.Fatalf("bootstrap error = %v, results = %d; want cancellation without results", err, len(hook.results))
		}
	})
	for _, tc := range []struct {
		name, provider string
		err            error
		want           int
	}{
		{"confirmed", "aistudio", marked, 1},
		{"wrapped and reworded", "aistudio", fmt.Errorf("stream: %w", reworded), 1},
		{"other provider", "gemini", marked, 0},
		{"untagged", "aistudio", tagged.customStatusError, 0},
		{"same text without marker", "aistudio", tagged, 0},
		{"other status", "aistudio", markedAIStudioFailure{taggedStreamFailure{customStatusError{code: 503, msg: payload}}}, 0},
		{"other transient error", "aistudio", taggedStreamFailure{customStatusError{code: 502, msg: `{"type":"error","error":{"type":"api_error","message":"Gemini response finished with MALFORMED_RESPONSE"}}`}}, 0},
		{"plain cancellation", "aistudio", context.Canceled, 0},
		{"deadline", "aistudio", context.DeadlineExceeded, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			hook := &deliveryReconcileResultHook{results: make(chan Result, 2)}
			manager := NewManager(nil, nil, hook)
			auth := &Auth{ID: "canceled-stream", Provider: tc.provider, Status: StatusActive}
			ctx, cancel := context.WithCancel(t.Context())
			cancel()
			// A ready error takes the direct receive path even after cancellation.
			// A repeated terminal error in the drain must not count twice.
			remaining := make(chan cliproxyexecutor.StreamChunk, 2)
			remaining <- cliproxyexecutor.StreamChunk{Err: tc.err}
			remaining <- cliproxyexecutor.StreamChunk{Err: tc.err}
			close(remaining)
			res := manager.wrapStreamResult(ctx, auth, tc.provider, "model", "model", nil, nil, remaining, OAuthModelAliasResult{}, true, cliproxyexecutor.Options{Stream: true}, 1)
			if _, ok := <-res.Chunks; ok {
				t.Fatal("forwarded a chunk after cancellation")
			}
			if got := len(hook.results); got != tc.want {
				t.Fatalf("result count = %d, want %d", got, tc.want)
			}
		})
	}
}

type deliveryReconcileResultHook struct {
	NoopHook
	results chan Result
}

func (h *deliveryReconcileResultHook) OnResult(_ context.Context, result Result) {
	select {
	case h.results <- result:
	default:
	}
}

func TestWrapStreamResultFragmentedTerminalChunkReconcilesOnEarlyCancel(t *testing.T) {
	hook := &deliveryReconcileResultHook{results: make(chan Result, 4)}
	manager := NewManager(nil, nil, hook)
	auth := &Auth{ID: "auth-fragmented-terminal", Provider: "plugin-provider", Status: StatusActive}

	deliveryCtx, finishDelivery := coreusage.WithStreamDelivery(context.Background())
	ctx, cancel := context.WithCancel(deliveryCtx)
	defer cancel()

	remaining := make(chan cliproxyexecutor.StreamChunk, 3)
	remaining <- cliproxyexecutor.StreamChunk{
		Payload: []byte("event: response.completed\ndata: {\"type\":\"response."),
	}
	remaining <- cliproxyexecutor.StreamChunk{
		Payload: []byte("completed\",\"response\":{\"id\":\"resp_frag_1\",\"status\":\"completed\"}}\n\n"),
	}
	// Keep remaining open after the fragmented terminal chunks to simulate upstream
	// teardown lag while downstream completes early.

	res := manager.wrapStreamResultWithCancel(
		ctx,
		auth,
		"plugin-provider",
		"test-model",
		"test-model",
		nil,
		nil,
		remaining,
		OAuthModelAliasResult{},
		true,
		cliproxyexecutor.Options{Stream: true},
		1,
		nil,
	)

	for range 2 {
		select {
		case chunk, ok := <-res.Chunks:
			if !ok || len(chunk.Payload) == 0 {
				t.Fatalf("unexpected chunk = (%+v, ok=%v)", chunk, ok)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("timed out reading fragmented terminal chunks")
		}
	}

	// Downstream reassembled response.completed, delivered it, and cancels early.
	finishDelivery(nil)
	cancel()

	for range res.Chunks {
	}

	select {
	case recorded := <-hook.results:
		if !recorded.Success || !recorded.CompletedResponse || recorded.AuthID != auth.ID {
			t.Fatalf("recorded result = %+v, want Success=true CompletedResponse=true AuthID=%q", recorded, auth.ID)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for recordExecutionResult after fragmented terminal chunk")
	}
}

func TestStreamCompletionTrackerFragments(t *testing.T) {
	t.Run("split_with_trailing_newline", func(t *testing.T) {
		var tracker streamCompletionTracker
		comp, incomp := tracker.Observe([]byte("dat"))
		if comp || incomp {
			t.Fatalf("fragment 1 = (%v, %v), want (false, false)", comp, incomp)
		}
		comp, incomp = tracker.Observe([]byte("a: {\"type\":\"response."))
		if comp || incomp {
			t.Fatalf("fragment 2 = (%v, %v), want (false, false)", comp, incomp)
		}
		comp, incomp = tracker.Observe([]byte("completed\",\"response\":{\"status\":\"completed\"}}\n\n"))
		if !comp || incomp {
			t.Fatalf("fragment 3 = (%v, %v), want (true, false)", comp, incomp)
		}
	})

	t.Run("split_without_trailing_newline", func(t *testing.T) {
		var tracker streamCompletionTracker
		comp, incomp := tracker.Observe([]byte("data: {\"type\":\"response."))
		if comp || incomp {
			t.Fatalf("fragment 1 = (%v, %v), want (false, false)", comp, incomp)
		}
		comp, incomp = tracker.Observe([]byte("completed\",\"response\":{\"status\":\"completed\"}}"))
		if !comp || incomp {
			t.Fatalf("fragment 2 = (%v, %v), want (true, false)", comp, incomp)
		}
	})

	t.Run("split_incomplete_terminal", func(t *testing.T) {
		var tracker streamCompletionTracker
		comp, incomp := tracker.Observe([]byte("data: {\"type\":\"response.in"))
		if comp || incomp {
			t.Fatalf("fragment 1 = (%v, %v), want (false, false)", comp, incomp)
		}
		comp, incomp = tracker.Observe([]byte("complete\",\"response\":{\"status\":\"incomplete\"}}\n"))
		if comp || !incomp {
			t.Fatalf("fragment 2 = (%v, %v), want (false, true)", comp, incomp)
		}
	})
}

func TestWrapStreamResultIncompleteTerminalReconcilesOnEarlyCancel(t *testing.T) {
	hook := &deliveryReconcileResultHook{results: make(chan Result, 4)}
	manager := NewManager(nil, nil, hook)
	auth := &Auth{ID: "auth-incomplete-terminal", Provider: "plugin-provider", Status: StatusActive}

	deliveryCtx, finishDelivery := coreusage.WithStreamDelivery(context.Background())
	ctx, cancel := context.WithCancel(deliveryCtx)
	defer cancel()

	remaining := make(chan cliproxyexecutor.StreamChunk, 2)
	remaining <- cliproxyexecutor.StreamChunk{
		Payload: []byte("event: response.incomplete\ndata: {\"type\":\"response.incomplete\",\"response\":{\"id\":\"resp_inc_1\",\"status\":\"incomplete\"}}\n\n"),
	}

	res := manager.wrapStreamResultWithCancel(
		ctx,
		auth,
		"plugin-provider",
		"test-model",
		"test-model",
		nil,
		nil,
		remaining,
		OAuthModelAliasResult{},
		true,
		cliproxyexecutor.Options{Stream: true},
		1,
		nil,
	)

	select {
	case chunk, ok := <-res.Chunks:
		if !ok || len(chunk.Payload) == 0 {
			t.Fatalf("unexpected chunk = (%+v, ok=%v)", chunk, ok)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out reading response.incomplete chunk")
	}

	// Downstream delivered response.incomplete and acknowledged delivery with nil
	// before the upstream stream reached EOF.
	finishDelivery(nil)
	cancel()

	for range res.Chunks {
	}

	select {
	case recorded := <-hook.results:
		if !recorded.Success || recorded.CompletedResponse || recorded.AuthID != auth.ID {
			t.Fatalf("recorded result = %+v, want Success=true CompletedResponse=false AuthID=%q", recorded, auth.ID)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for recordExecutionResult after delivered response.incomplete")
	}
}
