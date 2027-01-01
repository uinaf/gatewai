package executor

import "context"

type uinafHTTPUpstreamContextKey struct{}

// WithUinafHTTPUpstream marks a downstream websocket request that must use the HTTP upstream even when its credential supports websockets.
func WithUinafHTTPUpstream(ctx context.Context) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, uinafHTTPUpstreamContextKey{}, true)
}

// UinafHTTPUpstream reports whether the request must bypass the upstream websocket.
func UinafHTTPUpstream(ctx context.Context) bool {
	if ctx == nil {
		return false
	}
	raw := ctx.Value(uinafHTTPUpstreamContextKey{})
	enabled, ok := raw.(bool)
	return ok && enabled
}
