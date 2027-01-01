package openai

import (
	"testing"

	"github.com/gorilla/websocket"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/interfaces"
)

func TestUinafResponsesWebsocketAttemptFlagIsolation(t *testing.T) {
	var session uinafResponsesWebsocketRetry
	earlier := session.arm(true)
	current := session.arm(true)
	earlier.codexSelected.Store(true)
	errMsg := &interfaces.ErrorMessage{Error: &websocket.CloseError{
		Code: websocket.CloseMessageTooBig,
		Text: "upstream message too big",
	}}
	if current.messageTooBig(errMsg) {
		t.Fatal("flag set through an earlier attempt affected the next attempt")
	}
	current.codexSelected.Store(true)
	if !current.messageTooBig(errMsg) {
		t.Fatal("flag on the current attempt did not enable the HTTP retry")
	}
}
