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
  git add "$@"
  git commit -qm change
}
expect() {
  : > "$GITHUB_OUTPUT"
  bash "$plan" > /dev/null
  diff -u <(printf 'images=%s\nversion=%s.57\n' "$1" "${2:-8.2.0}") "$GITHUB_OUTPUT"
}

# A version bump, exactly as Renovate writes it: the tag and the submodule's commit.
pin() {
  git config -f .gitmodules submodule.cliproxyapi.branch "$1"
  git update-index --add --cacheinfo "160000,$2,cliproxyapi"
  git add .gitmodules
  git commit -qm pin
}
pin v8.2.0 1111111111111111111111111111111111111111
BASE=
expect '["api","console"]'

# Each case is compared with the last release, not with the previous commit.
case_() {
  BASE=$(git rev-parse HEAD)
  commit "${@:2}"
  expect "$1"
}
case_ '[]' README.md docs/a.md overlay/internal/a_test.go patches/0009-steady-tests.patch .github/workflows/a.yml \
  catalog/README.md catalog/apply-overlay.test.mjs renovate.json console/README.md console/src/a.test.ts console/tla/a.tla
case_ '["api"]' catalog/overlay/models.json
case_ '["api"]' catalog/removed.json
case_ '["api"]' Dockerfile.release
case_ '["api"]' patches/0001-topic.patch
case_ '["api"]' overlay/internal/a.go
case_ '["api"]' deps/go.mod
case_ '["api"]' scripts/tree.sh
case_ '["api"]' new-directory/a
case_ '["console"]' console/src/a.ts
commit docs/b.md
expect '["console"]'
case_ '["api","console"]' .go-version console/package.json
BASE=$(git rev-parse HEAD)
GITHUB_EVENT_NAME=workflow_dispatch expect '["api","console"]'
pin v8.3.1 2222222222222222222222222222222222222222
expect '["api"]' 8.3.1
BASE=$(git rev-parse HEAD)
git update-index --add --cacheinfo 160000,3333333333333333333333333333333333333333,catalog/upstream
git commit -qm models
expect '["api"]' 8.3.1

git rm -q --cached cliproxyapi
rm .gitmodules
if bash "$plan" 2> /dev/null; then echo "released without a version" >&2; exit 1; fi
