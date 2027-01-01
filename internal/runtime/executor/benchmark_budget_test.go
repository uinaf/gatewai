//go:build !darwin

package executor

import (
	"flag"
	"os"
	"strings"
	"testing"
)

// TestMain caps testing.Benchmark calls inside allocation tests at 50ms per
// call instead of Go's default one second. Explicit -benchtime and benchmark
// runs keep their own duration.
func TestMain(m *testing.M) {
	setTestBenchmarkBudget(os.Args[1:])
	os.Exit(m.Run())
}

func setTestBenchmarkBudget(args []string) {
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if strings.HasPrefix(arg, "-test.benchtime=") || arg == "-test.benchtime" {
			return
		}
		if strings.HasPrefix(arg, "-test.bench=") {
			if strings.TrimPrefix(arg, "-test.bench=") != "" {
				return
			}
		} else if arg == "-test.bench" && i+1 < len(args) && args[i+1] != "" {
			return
		}
	}
	_ = flag.Set("test.benchtime", "50ms")
}
