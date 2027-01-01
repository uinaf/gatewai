package cliproxy

import "context"

// uinafRegisterStartupModels registers models before the file watcher delivers auths.
func uinafRegisterStartupModels(ctx context.Context, s *Service) {
	// The HTTP server starts before the file watcher delivers auths, so models
	// are registered here; otherwise the first requests find no provider.
	s.registerModelsForAuthBatch(ctx, s.coreManager.List())
	s.coreManager.RefreshSchedulerAll()
}
