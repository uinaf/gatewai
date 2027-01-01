package openai

import (
	"context"
	"sync/atomic"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/interfaces"
	cliproxyexecutor "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/executor"
	log "github.com/sirupsen/logrus"
)

// Tests coordinate replay and disconnect on a single upgraded connection.
type responsesWebsocketReplayHooks struct {
	beforeReplayClose         func()
	afterDisconnectSubscriber func()
}

// ResponsesWebsocket upgrades an incoming HTTP request to a websocket connection.
func (h *OpenAIResponsesAPIHandler) ResponsesWebsocket(c *gin.Context) {
	h.responsesWebsocket(c, responsesWebsocketReplayHooks{})
}

func (h responsesWebsocketReplayHooks) beforeReplayCloseRun() {
	if h.beforeReplayClose != nil {
		h.beforeReplayClose()
		return
	}
	if hook := responsesWebsocketBeforeReplayCloseHook.Load(); hook != nil && *hook != nil {
		(*hook)()
	}
}

func (h responsesWebsocketReplayHooks) afterDisconnectSubscriberRun() {
	if h.afterDisconnectSubscriber != nil {
		h.afterDisconnectSubscriber()
		return
	}
	if hook := responsesWebsocketAfterDisconnectSubscriberHook.Load(); hook != nil && *hook != nil {
		(*hook)()
	}
}

// uinafUpstreamWebsocketMessageTooBig reports whether the upstream websocket rejected a request message as too big (1009).
func uinafUpstreamWebsocketMessageTooBig(err error) bool {
	matched, payload := websocketClosePayloadForUpstreamError(err)
	return matched && len(payload) >= 2 && int(payload[0])<<8|int(payload[1]) == websocket.CloseMessageTooBig
}

// uinafResponsesWebsocketRetry carries the Codex 1009 HTTP retry state across
// turns of one downstream websocket session.
type uinafResponsesWebsocketRetry struct {
	httpUpstream bool
	payload      []byte
	epoch        uint64
	armed        atomic.Bool
}

// uinafResponsesWebsocketAttempt holds the retry state of one attempt. Its
// codexSelected flag stays isolated from callbacks of other attempts.
type uinafResponsesWebsocketAttempt struct {
	retry         *uinafResponsesWebsocketRetry
	retryOverHTTP bool
	codexSelected atomic.Bool
}

func (r *uinafResponsesWebsocketRetry) upstreamMode() string {
	if r.httpUpstream {
		return responsesWebsocketUpstreamModeHTTP
	}
	return ""
}

func (r *uinafResponsesWebsocketRetry) ignoreDisconnect(provider string, err error) bool {
	return provider == "codex" && r.armed.Load() && uinafUpstreamWebsocketMessageTooBig(err)
}

func (r *uinafResponsesWebsocketRetry) arm(eligible bool) *uinafResponsesWebsocketAttempt {
	retryOverHTTP := eligible && !r.httpUpstream
	r.armed.Store(r.httpUpstream || retryOverHTTP)
	return &uinafResponsesWebsocketAttempt{retry: r, retryOverHTTP: retryOverHTTP}
}

func (r *uinafResponsesWebsocketRetry) withHTTPUpstream(ctx context.Context) context.Context {
	if r.httpUpstream {
		return cliproxyexecutor.WithUinafHTTPUpstream(ctx)
	}
	return ctx
}

func (a *uinafResponsesWebsocketAttempt) messageTooBig(errMsg *interfaces.ErrorMessage) bool {
	return a.retryOverHTTP && a.retry.armed.Load() && a.codexSelected.Load() && uinafUpstreamWebsocketMessageTooBig(errMsg.Error)
}

func (a *uinafResponsesWebsocketAttempt) suppressError(replay func(*interfaces.ErrorMessage) bool) func(*interfaces.ErrorMessage) bool {
	return func(errMsg *interfaces.ErrorMessage) bool {
		return a.messageTooBig(errMsg) || replay(errMsg)
	}
}

func (a *uinafResponsesWebsocketAttempt) commit(committed *atomic.Bool) {
	if a.retryOverHTTP {
		a.retry.armed.Store(false)
	}
	committed.Store(true)
}

func (a *uinafResponsesWebsocketAttempt) handleTooBig(errMsg *interfaces.ErrorMessage, payload []byte, epoch uint64, sessionID string) bool {
	if errMsg == nil || !a.messageTooBig(errMsg) {
		return false
	}
	log.Infof("responses websocket: upstream message too big, retrying over HTTP id=%s", sessionID)
	a.retry.httpUpstream = true
	a.retry.payload, a.retry.epoch = payload, epoch
	return true
}
