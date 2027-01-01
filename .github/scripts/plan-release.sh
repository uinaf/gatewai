#!/usr/bin/env bash
# Name the version, and the images that changed since the last successful release.
set -euo pipefail

upstream=$(sed -nE 's/^- CLIProxyAPI v([0-9]+\.[0-9]+\.[0-9]+):.*/\1/p' README.md)
[[ $upstream =~ ^[0-9.]+$ ]] || { echo "README.md names no CLIProxyAPI version" >&2; exit 1; }

base=$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/release.yml/runs?branch=main&status=success&per_page=1" \
  --jq '.workflow_runs[0].head_sha // ""')
if [[ -n $base ]]; then git fetch --quiet --depth=1 origin "$base"; fi

# A new path ships by default. List here only what never reaches an image.
changed() {
  [[ $GITHUB_EVENT_NAME == workflow_dispatch || -z $base ]] ||
    ! git diff --quiet "$base" HEAD -- "$@" ':(exclude)*.md' ':(exclude)*_test.go' ':(exclude)*.test.*'
}
images=()
if changed . ':(exclude)console' ':(exclude).github' ':(exclude)docs' \
  ':(exclude,glob)catalog/*' ':(exclude)catalog/overlay' ':(exclude)internal/registry/models' \
  ':(exclude)examples' ':(exclude)test' ':(exclude)assets' ':(exclude)renovate.json'; then
  images+=('"api"')
fi
if changed console ':(exclude)console/tla'; then images+=('"console"'); fi

list=$(IFS=,; echo "[${images[*]-}]")
printf 'images=%s\nversion=%s\n' "$list" "$upstream.$GITHUB_RUN_NUMBER" | tee -a "$GITHUB_OUTPUT"
