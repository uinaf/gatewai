#!/usr/bin/env bash
set -euo pipefail

plan=$PWD/.github/scripts/plan-release.sh
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export GIT_CONFIG_GLOBAL=$work/config GITHUB_OUTPUT=$work/output
export GITHUB_REPOSITORY=uinaf/gatewai GITHUB_RUN_NUMBER=57 GITHUB_EVENT_NAME=push BASE
git config --global user.name test
git config --global user.email test@example.org
git init -q -b main "$work/repo"
cd "$work/repo"
git remote add origin "$work/repo"
gh() { echo "$BASE"; }
export -f gh

commit() {
  local path
  for path in "$@"; do
    mkdir -p "$(dirname "$path")"
    echo "$RANDOM" >> "$path"
  done
  git add .
  git commit -qm change
}
expect() {
  : > "$GITHUB_OUTPUT"
  bash "$plan" > /dev/null
  diff -u <(printf 'images=%s\nversion=8.2.0.57\n' "$1") "$GITHUB_OUTPUT"
}

echo '- CLIProxyAPI v8.2.0: [English](https://example.org)' > README.md
commit sdk/api.go
BASE=
expect '["api","console"]'

# Each case is compared with the last release, not with the previous commit.
case_() {
  BASE=$(git rev-parse HEAD)
  commit "${@:2}"
  expect "$1"
}
case_ '[]' docs/a.md internal/README.md internal/a_test.go test/a.go .github/workflows/a.yml \
  catalog/overlay/models.json catalog/refresh.sh internal/registry/models/models.json console/README.md console/src/a.test.ts console/tla/a.tla
case_ '["api"]' catalog/models/models.json
case_ '["api"]' Dockerfile.release
case_ '["api"]' new-directory/a.go
case_ '["console"]' console/src/a.ts
commit docs/b.md
expect '["console"]'
case_ '["api","console"]' go.mod console/package.json
BASE=$(git rev-parse HEAD)
GITHUB_EVENT_NAME=workflow_dispatch expect '["api","console"]'

: > README.md
if bash "$plan" 2> /dev/null; then echo "released without a version" >&2; exit 1; fi
