package executor

import (
	"strings"

	"github.com/MoeForge/moego/ojson"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/runtime/executor/helps"
	sdktranslator "github.com/router-for-me/CLIProxyAPI/v8/sdk/translator"
)

// The Claude translator produced an error event. Keep its terminal cause
// distinguishable from other zero-output 502s even if the client disconnects.
type aiStudioMalformedFunctionCall struct{ statusErr }

func (e aiStudioMalformedFunctionCall) Unwrap() error                       { return e.statusErr }
func (aiStudioMalformedFunctionCall) IsAIStudioMalformedFunctionCall() bool { return true }

func uinafZeroOutputStatusErr(streamErr error, responseFormat sdktranslator.Format, finishReason string) error {
	// Preserve the marked error captured from the translated event.
	if _, marked := streamErr.(aiStudioMalformedFunctionCall); marked {
		return streamErr
	}
	return newGeminiZeroOutputStatusErr(helps.GeminiZeroOutputErrorMessage(responseFormat, finishReason))
}

func uinafCaptureClaudeError(responseFormat sdktranslator.Format, frame []byte, lines [][]byte, streamErr *error) {
	helps.CaptureTranslatedClaudeStreamError(responseFormat, lines, streamErr, func(msg string) error {
		// Grounding chunks count as visible to the zero-output guard,
		// but Claude can still emit an error for a textless candidate.
		reason := ojson.GetBytesNoCopy(helps.JSONPayload(frame), "candidates.0.finishReason").String()
		if strings.EqualFold(strings.TrimSpace(reason), "MALFORMED_FUNCTION_CALL") {
			return aiStudioMalformedFunctionCall{newGeminiZeroOutputStatusErr(msg)}
		}
		return newGeminiTranslatedClaudeErrorStatusErr(msg)
	})
}
