package management

import "strings"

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
