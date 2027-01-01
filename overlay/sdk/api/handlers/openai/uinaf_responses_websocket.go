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
	httpUpstream  bool
	payload       []byte
	epoch         uint64
	armed         atomic.Bool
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

func (r *uinafResponsesWebsocketRetry) arm(eligible bool) bool {
	r.codexSelected.Store(false)
	retryOverHTTP := eligible && !r.httpUpstream
	r.armed.Store(r.httpUpstream || retryOverHTTP)
	return retryOverHTTP
}

func (r *uinafResponsesWebsocketRetry) withHTTPUpstream(ctx context.Context) context.Context {
	if r.httpUpstream {
		return cliproxyexecutor.WithUinafHTTPUpstream(ctx)
	}
	return ctx
}

func (r *uinafResponsesWebsocketRetry) messageTooBig(errMsg *interfaces.ErrorMessage, retryOverHTTP bool) bool {
	return retryOverHTTP && r.armed.Load() && r.codexSelected.Load() && uinafUpstreamWebsocketMessageTooBig(errMsg.Error)
}

func (r *uinafResponsesWebsocketRetry) suppressError(retryOverHTTP bool, replay func(*interfaces.ErrorMessage) bool) func(*interfaces.ErrorMessage) bool {
	return func(errMsg *interfaces.ErrorMessage) bool {
		return r.messageTooBig(errMsg, retryOverHTTP) || replay(errMsg)
	}
}

func (r *uinafResponsesWebsocketRetry) commit(committed *atomic.Bool, retryOverHTTP bool) {
	if retryOverHTTP {
		r.armed.Store(false)
	}
	committed.Store(true)
}

func (r *uinafResponsesWebsocketRetry) handleTooBig(errMsg *interfaces.ErrorMessage, retryOverHTTP bool, payload []byte, epoch uint64, sessionID string) bool {
	if errMsg == nil || !r.messageTooBig(errMsg, retryOverHTTP) {
		return false
	}
	log.Infof("responses websocket: upstream message too big, retrying over HTTP id=%s", sessionID)
	r.httpUpstream = true
	r.payload, r.epoch = payload, epoch
	return true
}
