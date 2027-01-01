// Package deps raises CLIProxyAPI's dependencies to the versions in go.mod.
package deps

import (
	_ "github.com/andybalholm/brotli"
	_ "github.com/klauspost/compress"
	_ "github.com/pion/dtls/v3"
	_ "golang.org/x/crypto/cryptobyte"
	_ "golang.org/x/net/idna"
	_ "golang.org/x/sync/errgroup"
	_ "golang.org/x/sys/cpu"
	_ "golang.org/x/text/transform"
)
