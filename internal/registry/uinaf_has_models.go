package registry

// HasModels reports whether any registered client serves at least one model.
func (r *ModelRegistry) HasModels() bool {
	r.mutex.RLock()
	defer r.mutex.RUnlock()
	return len(r.models) > 0
}
