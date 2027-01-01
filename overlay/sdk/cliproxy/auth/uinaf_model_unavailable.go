package auth

import (
	"net/http"
	"time"
)

// NewModelUnavailableError reports a known model that no credential serves right now.
// It is a retryable 503 carrying Retry-After, so clients back off instead of failing.
func NewModelUnavailableError(message string, retryAfter time.Duration) error {
	return &authUnavailableError{
		base: &Error{
			Code:       "model_unavailable",
			Message:    message,
			Retryable:  true,
			HTTPStatus: http.StatusServiceUnavailable,
		},
		retryAfter: retryAfter,
	}
}
