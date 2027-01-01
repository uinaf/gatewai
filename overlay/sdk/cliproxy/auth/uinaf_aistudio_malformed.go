package auth

import (
	"errors"
	"net/http"
)

// isMarkedAIStudioMalformedCall reports a marked AI Studio malformed function
// call. If the client cancels before the paired error event is delivered, the
// structured 502 arrives without PairedTerminalError and only the marker
// identifies it.
func isMarkedAIStudioMalformedCall(provider string, err error) bool {
	if provider != "aistudio" || err == nil ||
		statusCodeFromError(err) != http.StatusBadGateway || errorCodeFromError(err) != ErrorCodeTransientTransport {
		return false
	}
	var marker interface{ IsAIStudioMalformedFunctionCall() bool }
	return errors.As(err, &marker) && marker.IsAIStudioMalformedFunctionCall()
}
