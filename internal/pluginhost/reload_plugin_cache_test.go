//go:build cgo && (linux || darwin || freebsd)

package pluginhost

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

var reloadTestPluginVersions = []int{1, 2, 3, 4, 5, 6, 7, 8}

type reloadTestPluginBuild struct {
	once sync.Once
	path string
	err  error
}

var (
	reloadTestPluginDir      string
	reloadTestPluginBuilds   = map[int]*reloadTestPluginBuild{}
	reloadTestPluginPrefetch sync.WaitGroup
)

func init() {
	for _, version := range reloadTestPluginVersions {
		reloadTestPluginBuilds[version] = &reloadTestPluginBuild{}
	}
}

func TestMain(m *testing.M) {
	if _, errLook := exec.LookPath("go"); errLook == nil {
		if dir, errDir := os.MkdirTemp("", "gatewai-plugin-test-"); errDir == nil {
			reloadTestPluginDir = dir
			if !hasTestRunFilter() {
				startPrefetchReloadTestPlugins()
			}
		}
	}
	code := m.Run()
	reloadTestPluginPrefetch.Wait()
	if reloadTestPluginDir != "" {
		_ = os.RemoveAll(reloadTestPluginDir)
	}
	os.Exit(code)
}

func hasTestRunFilter() bool {
	for _, arg := range os.Args[1:] {
		if arg == "-test.run" || strings.HasPrefix(arg, "-test.run=") {
			return true
		}
	}
	return false
}

func startPrefetchReloadTestPlugins() {
	slots := make(chan struct{}, 4)
	for _, version := range reloadTestPluginVersions {
		reloadTestPluginPrefetch.Add(1)
		go func(version int) {
			defer reloadTestPluginPrefetch.Done()
			slots <- struct{}{}
			defer func() { <-slots }()
			_, _ = buildReloadTestPluginVersion(version)
		}(version)
	}
}

func buildReloadTestPluginVersion(version int) (string, error) {
	build := reloadTestPluginBuilds[version]
	if build == nil {
		return "", fmt.Errorf("unknown reload test plugin version %d", version)
	}
	build.once.Do(func() {
		if reloadTestPluginDir == "" {
			build.err = fmt.Errorf("plugin build directory unavailable")
			return
		}
		outPath := filepath.Join(reloadTestPluginDir, fmt.Sprintf("plugin-v%d%s", version, testPluginLibraryExtension()))
		cmd := exec.Command("go", "build", "-buildmode=c-shared", "-o", outPath, ".")
		cmd.Dir = filepath.Join("testdata", "loader_unix_reload_plugin")
		cmd.Env = append(os.Environ(), "CGO_ENABLED=1", fmt.Sprintf("CGO_CFLAGS=-DPLUGIN_VERSION=%d", version))
		if output, errBuild := cmd.CombinedOutput(); errBuild != nil {
			build.err = fmt.Errorf("%w\n%s", errBuild, output)
			return
		}
		build.path = outPath
	})
	return build.path, build.err
}

func readReloadTestPluginBytes(t *testing.T, version int) []byte {
	t.Helper()
	if _, errGo := exec.LookPath("go"); errGo != nil {
		t.Skipf("go toolchain unavailable: %v", errGo)
	}
	path, errBuild := buildReloadTestPluginVersion(version)
	if errBuild != nil {
		t.Fatalf("build test plugin (v%d): %v", version, errBuild)
	}
	data, errRead := os.ReadFile(path)
	if errRead != nil {
		t.Fatalf("read test plugin (v%d): %v", version, errRead)
	}
	return data
}
