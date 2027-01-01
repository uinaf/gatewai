//go:build cgo && (linux || darwin || freebsd)

package pluginhost

import (
	"os"
	"time"
)

func finishProbeStderr(reader *os.File, done <-chan struct{}) {
	// Wait can return with diagnostics still in the pipe. Bound the drain
	// because a grandchild may keep the write end open indefinitely.
	select {
	case <-done:
	case <-time.After(100 * time.Millisecond):
	}
	_ = reader.Close()
	<-done
}
