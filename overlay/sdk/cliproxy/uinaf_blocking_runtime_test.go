package cliproxy

import "sync"

type uinafBlockingRuntime struct {
	started chan struct{}
	release <-chan struct{}
	once    sync.Once
}

func (r *uinafBlockingRuntime) GetClientID() string {
	r.once.Do(func() {
		close(r.started)
		<-r.release
	})
	return ""
}
