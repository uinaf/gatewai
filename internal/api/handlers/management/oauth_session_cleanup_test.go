package management

import (
	"strings"
	"testing"
	"time"
)

// deleteOAuthSessionForTest removes a session even after it completed, so
// repeated test runs do not collide on fixed OAuth state values.
func deleteOAuthSessionForTest(state string) {
	state = strings.TrimSpace(state)
	if state == "" {
		return
	}
	oauthSessions.mu.Lock()
	delete(oauthSessions.sessions, state)
	oauthSessions.mu.Unlock()
}

// freshOAuthSessionStoreForTest resets the shared store under its lock so
// background OAuth watchers never race with swapping the package variable.
func freshOAuthSessionStoreForTest(t *testing.T, ttl time.Duration) *oauthSessionStore {
	t.Helper()
	if ttl <= 0 {
		ttl = oauthSessionTTL
	}
	completedTTL := oauthCompletedSessionTTL
	if ttl < completedTTL {
		completedTTL = ttl
	}
	store := oauthSessions
	store.mu.Lock()
	originalTTL, originalCompletedTTL, originalSessions := store.ttl, store.completedTTL, store.sessions
	store.ttl = ttl
	store.completedTTL = completedTTL
	store.sessions = make(map[string]oauthSession)
	store.mu.Unlock()
	t.Cleanup(func() {
		store.mu.Lock()
		store.ttl = originalTTL
		store.completedTTL = originalCompletedTTL
		store.sessions = originalSessions
		store.mu.Unlock()
	})
	return store
}
