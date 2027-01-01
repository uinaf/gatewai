#!/usr/bin/env bash
# Build tree/: CLIProxyAPI with our files and patches on top, one commit per patch.
#   scripts/tree.sh           build it. Extra options go to git am, such as -3
#   scripts/tree.sh save      write the commits in tree/ back to patches/ and overlay/
#   scripts/tree.sh packages  list the Go packages that our files and patches touch
set -euo pipefail
cd "$(dirname "$0")/.."

version=$(git config -f .gitmodules submodule.cliproxyapi.branch)
# Both mark commits in tree/: where the patches start, and what the last build or save left.
base=refs/gatewai/base
done=refs/gatewai/done
tree() { git -C tree -c user.name=gatewai -c user.email=gatewai@localhost -c commit.gpgSign=false -c core.hooksPath=/dev/null "$@"; }
fail() {
  if [[ -n ${GITHUB_ACTIONS:-} ]]; then echo "::error::$*"; else echo "error: $*" >&2; fi
  exit 1
}

case ${1:-} in
  save)
    [[ -z $(tree status --porcelain) ]] || fail "tree/ has uncommitted changes. Commit them, one commit per patch."
    ours=()
    while IFS= read -r file; do
      ours+=(":(exclude)$file")
      cp "tree/$file" "overlay/$file"
    done < <(cd overlay && find . -type f | cut -c3-)
    rm -f patches/*.patch
    tree format-patch -q -N --zero-commit --no-signature --no-stat --full-index -o "$PWD/patches" $base -- . "${ours[@]}"
    tree update-ref $done HEAD
    exit
    ;;
  packages)
    cd tree
    # -e skips folders whose files all need a build tag.
    git diff --name-only --diff-filter=d "$(git -C ../cliproxyapi rev-parse HEAD)" HEAD -- '*.go' |
      sed -E 's|^|./|; s|/[^/]*$||' | sort -u |
      xargs go list -e -f '{{if or .GoFiles .TestGoFiles .XTestGoFiles}}{{.ImportPath}}{{end}}'
    exit
    ;;
esac

[[ -e cliproxyapi/go.mod && -e catalog/upstream/models.json ]] || fail "A submodule is empty. Run: git submodule update --init"
if [[ -e tree ]]; then
  [[ -z $(tree status --porcelain) && $(tree rev-parse HEAD) == "$(tree rev-parse $done)" ]] ||
    fail "tree/ has work that is not in patches/. Run 'scripts/tree.sh save', or delete tree/."
  git -C cliproxyapi worktree remove --force ../tree
fi
git -C cliproxyapi worktree prune
git -C cliproxyapi worktree add --quiet --detach ../tree

while IFS= read -r file; do
  [[ ! -e tree/$file ]] || fail "CLIProxyAPI $version now has its own $file. Rename or drop overlay/$file."
done < <(cd overlay && find . -type f | cut -c3-)
cp -R overlay/. tree/
tree add --all --force
tree commit --quiet --message overlay
tree update-ref $base HEAD

if ! output=$(tree am "$@" "$PWD"/patches/*.patch 2>&1); then
  tree update-ref $done HEAD
  patches=(patches/*.patch)
  next=$(cat "$(tree rev-parse --path-format=absolute --git-path rebase-apply/next)" 2> /dev/null) || fail "$output"
  files=$(sed -nE 's/^error: patch failed: (.*):[0-9]+$/\1/p; s/^error: (.*): (does not exist|already exists) in index$/\1/p; s/^CONFLICT .* in (.*)$/\1/p' <<< "$output" | sort -u | xargs)
  fail "${patches[next - 1]} does not fit CLIProxyAPI $version: ${files:-$output}"
fi
tree update-ref $done HEAD

# Go picks the higher version of each dependency: upstream's, or ours from deps/go.mod.
rm -f go.work.sum
{
  printf 'go %s\n\nuse (\n\t./deps\n\t./tree\n' "$(cat .go-version)"
  # Some tests build a plugin that is a module of its own.
  find tree/internal tree/sdk -name go.mod | sed -E 's|^(.*)/go.mod$|\t./\1|' | sort
  echo ')'
} > go.work
# Upstream's tests expect upstream's models. A release build embeds ours with -overlay.
rm -rf catalog/models
if ! output=$(node catalog/apply-overlay.mjs --upstream catalog/upstream --overlay catalog/overlay --out catalog/models 2>&1); then
  reason=$(sed -nE 's/^(Syntax)?Error: //p' <<< "$output" | head -1)
  fail "catalog/overlay does not fit the models in catalog/upstream: ${reason:-$output}"
fi
grep '^already upstream' <<< "$output" || true
separator='{"Replace":{'
for file in catalog/models/*.json; do
  printf '%s"%s":"%s"' "$separator" "$PWD/tree/internal/registry/models/${file##*/}" "$PWD/$file"
  separator=,
done > release.json
echo '}}' >> release.json
