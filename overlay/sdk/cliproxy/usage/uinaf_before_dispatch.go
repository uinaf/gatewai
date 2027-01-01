package usage

import "context"

func uinafBeforeDispatch(m *Manager, ctx context.Context, record Record) {
	if m.BeforeDispatch != nil && !record.Fail.StateOnly {
		safeInvoke(m.BeforeDispatch, ctx, record)
	}
}
