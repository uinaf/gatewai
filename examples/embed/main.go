// Command embed runs the proxy from the working directory's config.yaml.
package main

import (
	"context"
	"errors"
	"log"
	"os"
	"os/signal"

	"github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/config"
)

func main() {
	const path = "config.yaml"
	cfg, err := config.LoadConfig(path)
	if err != nil {
		log.Fatal(err)
	}
	service, err := cliproxy.NewBuilder().WithConfig(cfg).WithConfigPath(path).Build()
	if err != nil {
		log.Fatal(err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	if err := service.Run(ctx); err != nil && !errors.Is(err, context.Canceled) {
		log.Fatal(err)
	}
}
