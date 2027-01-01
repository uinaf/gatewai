package misc

import log "github.com/sirupsen/logrus"

var uinafNoAntigravityVersionFetch bool

func DisableAntigravityVersionFetch() {
	uinafNoAntigravityVersionFetch = true
}

func uinafSkipAntigravityVersionUpdater() bool {
	if !uinafNoAntigravityVersionFetch {
		return false
	}
	log.Info("antigravity version refresh disabled; reporting the fallback version")
	return true
}
