#!/usr/bin/env bash
# Name the version, and the images that changed since the last successful release.
set -euo pipefail

upstream=$(git config -f .gitmodules submodule.cliproxyapi.branch || true)
[[ $upstream =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo ".gitmodules names no CLIProxyAPI release" >&2; exit 1; }

base=$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/release.yml/runs?branch=main&status=success&per_page=1" \
  --jq '.workflow_runs[0].head_sha // ""')
if [[ -n $base ]]; then git fetch --quiet --depth=1 origin "$base"; fi

# A new path ships by default. List here only what never reaches an image.
changed() {
  [[ $GITHUB_EVENT_NAME == workflow_dispatch || -z $base ]] ||
    ! git diff --quiet "$base" HEAD -- "$@" ':(exclude)*.md' ':(exclude)*_test.go' ':(exclude)*.test.*'
}
images=()
if changed . ':(exclude)console' ':(exclude).github' ':(exclude)docs' ':(exclude)assets' \
  ':(exclude,glob)catalog/*' ':(exclude)catalog/overlay' ':(exclude)patches/*-steady-tests.patch' \
  ':(exclude).gitignore' ':(exclude)lefthook.yml' ':(exclude)renovate.json'; then
  images+=('"api"')
fi
if changed console ':(exclude)console/tla'; then images+=('"console"'); fi

list=$(IFS=,; echo "[${images[*]-}]")
printf 'images=%s\nversion=%s\n' "$list" "${upstream#v}.$GITHUB_RUN_NUMBER" | tee -a "$GITHUB_OUTPUT"
