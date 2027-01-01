#!/usr/bin/env bash
# Put the newest CLIProxyAPI release and model catalog on main, once Verify passes on that commit.
# This job can write to main, so it never runs code from upstream.
set -euo pipefail

upstream=router-for-me/CLIProxyAPI
repo=repos/$GITHUB_REPOSITORY
branch=sync/cliproxyapi
base=$(git rev-parse HEAD)

fail() { echo "::error::$*"; exit 1; }
imported() { git log -1 --format=%h --grep="^Upstream-Commit: $1$"; }

installed=$(sed -nE 's/^- CLIProxyAPI (v[0-9]+\.[0-9]+\.[0-9]+):.*/\1/p' README.md)
latest=$(gh api "repos/$upstream/releases/latest" --jq .tag_name)
[[ $installed =~ ^v[0-9.]+$ && $latest =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "Unexpected version: $installed, $latest"
# Upstream can withdraw a release. Never go back to an older one.
latest=$(printf '%s\n' "$installed" "$latest" | sort -V | tail -1)

# The models come first, while every script here is still ours.
bash catalog/refresh.sh
git add catalog/models
message="build: update the model catalog"

if [[ $latest != "$installed" ]]; then
  git fetch --quiet --no-tags --depth=1 "https://github.com/$upstream.git" \
    "+refs/tags/$installed:refs/upstream/old" "+refs/tags/$latest:refs/upstream/new"
  new=$(git rev-parse 'refs/upstream/new^{commit}')
  [[ -n $(imported "$(git rev-parse 'refs/upstream/old^{commit}')") ]] ||
    fail "No commit on main has the Upstream-Commit line of $installed"
  before=$(imported "$new")
  if [[ -n $before ]]; then
    echo "$before imported $latest and someone reverted it. Skipping it."
    latest=$installed
  fi
fi
if [[ $latest != "$installed" ]]; then
  [[ ${latest%%.*} == "${installed%%.*}" ]] || fail "$latest is a new major version. Import it by hand."
  # These paths are ours.
  git diff --binary refs/upstream/old refs/upstream/new -- . ':(exclude).github' ':(exclude)assets' \
    ':(exclude)README*.md' ':(exclude)AGENTS.md' ':(exclude)CLAUDE.md' ':(exclude)console' \
    ':(exclude)catalog' ':(exclude)lefthook.yml' > "$RUNNER_TEMP/delta"
  if [[ -s $RUNNER_TEMP/delta ]] &&
    ! git apply --index --3way --whitespace=nowarn "$RUNNER_TEMP/delta" 2> "$RUNNER_TEMP/errors"; then
    files=$(git diff --name-only --diff-filter=U | xargs)
    fail "$latest conflicts with our changes. Import it by hand: ${files:-$(grep -m1 '^error:' "$RUNNER_TEMP/errors")}"
  fi
  sed -i.bak -E "/CLIProxyAPI/ s/v[0-9]+\.[0-9]+\.[0-9]+/$latest/g" README.md
  rm README.md.bak
  git add README.md
  message="build: sync CLIProxyAPI $latest"$'\n\n'"Upstream-Commit: $new"
fi
title=${message%%$'\n'*}
if git diff --cached --quiet; then echo "Already at $installed with the current models"; exit 0; fi

# One branch, replaced every day. Keep it only when a person worked on it.
if git rev-parse --quiet --verify "origin/$branch" > /dev/null; then
  people=$(git log --format='%an, %cn' "HEAD..origin/$branch" | grep -vFx 'github-actions[bot], GitHub' || true)
  [[ -z $people ]] || fail "Someone is working on $branch. Merge or delete it first."
  gh api -X DELETE "$repo/git/refs/heads/$branch"
fi
gh api "$repo/git/refs" -f ref="refs/heads/$branch" -f sha="$base" --silent

# main accepts only signed commits, and GitHub signs the ones it creates.
{
  git diff --cached --no-renames --name-only --diff-filter=d -z | while IFS= read -r -d '' path; do
    git show ":$path" | base64 | jq -Rsc --arg path "$path" '{path: $path, contents: gsub("\n"; "")}'
  done
  git diff --cached --no-renames --name-only --diff-filter=D -z | while IFS= read -r -d '' path; do
    jq -nc --arg path "$path" '{path: $path}'
  done
} | jq -s --arg repo "$GITHUB_REPOSITORY" --arg branch "$branch" --arg base "$base" --arg title "$title" --arg body "${message#"$title"}" '{
  query: "mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid tree { oid } } } }",
  variables: {input: {
    branch: {repositoryNameWithOwner: $repo, branchName: $branch},
    expectedHeadOid: $base,
    message: {headline: $title, body: ($body | ltrimstr("\n\n"))},
    fileChanges: {additions: map(select(.contents != null)), deletions: map(select(.contents == null))}
  }}}' > "$RUNNER_TEMP/commit.json"
read -r commit tree < <(gh api graphql --input "$RUNNER_TEMP/commit.json" \
  --jq '.data.createCommitOnBranch.commit | "\(.oid) \(.tree.oid)"')
# The API drops file modes and links.
[[ $tree == "$(git write-tree)" ]] || fail "GitHub could not store every file of \"$title\". Import it by hand."

url=$(gh workflow run verify.yml --repo "$GITHUB_REPOSITORY" --ref "$branch")
run=${url##*/}
gh run watch "$run" --repo "$GITHUB_REPOSITORY" --interval 15 > /dev/null || true
result=$(gh api "$repo/actions/runs/$run" --jq '[.head_sha, .event, .path, .conclusion] | join(" ")')
[[ $result == "$commit workflow_dispatch .github/workflows/verify.yml success" ]] ||
  fail "Verify did not pass for \"$title\". The commit is on $branch: $url"

# The branch rule ignores the check of a dispatched run, so repeat its result as a status.
gh api "$repo/statuses/$commit" -f context=verify -f state=success -f target_url="$url" --silent
pushed=true
gh api -X PATCH "$repo/git/refs/heads/main" -f sha="$commit" -F force=false --silent || pushed=false
main=$(gh api "$repo/git/ref/heads/main" --jq .object.sha)
if [[ $pushed == false && $main == "$base" ]]; then fail "GitHub refused to move main to $commit"; fi
gh api -X DELETE "$repo/git/refs/heads/$branch"
if [[ $pushed == false ]]; then echo "main moved during the tests. The next run tries again."; exit 0; fi

# A push with this token starts no workflow.
for workflow in release.yml go-cache.yml; do
  gh workflow run "$workflow" --repo "$GITHUB_REPOSITORY" --ref main ||
    fail "main has \"$title\", but $workflow did not start. Start it by hand."
done
