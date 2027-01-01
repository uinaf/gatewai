#!/usr/bin/env bash
set -euo pipefail

die() { echo "$*" >&2; exit 1; }
current() { echo "$*"; exit 0; }

upstream=router-for-me/CLIProxyAPI
repo=uinaf/gatewai
branch=sync/cliproxyapi
plan=${RUNNER_TEMP:?}/upstream.json

prepare_fork() {
  local tag base ahead installed page=1
  tag=$(gh api "repos/$upstream/releases/latest" --jq .tag_name)
  [[ $tag =~ ^v8\.[0-9]+\.[0-9]+$ ]] || die "Review upstream version before importing"
  source_sha=$(gh api "repos/$upstream/commits/$tag" --jq .sha)
  [[ $source_sha =~ ^[a-f0-9]{40}$ ]] || die "Invalid upstream release"
  # Pin every page to the same fork head and stop at the newest valid trailer.
  while :; do
    base=$(gh api "repos/$repo/commits?sha=$parent&per_page=100&page=$page" |
      jq -er 'first(.[].commit.message | split("\n")[] |
        capture("^Upstream-Commit: (?<sha>[a-f0-9]{40})$").sha) //
        (if length == 100 then "next" else "" end)')
    [[ $base == next ]] || break
    ((page += 1))
  done
  [[ $base =~ ^[a-f0-9]{40}$ ]] || die "Missing upstream baseline"
  [[ $base != "$source_sha" ]] || current "Already at $tag"
  ahead=$(gh api "repos/$upstream/compare/$base...$source_sha" --jq .status)
  [[ $ahead == ahead ]] || die "Upstream release does not advance the recorded baseline"

  # Only populate an isolated Git index. Never check out or execute upstream files.
  git init -q "$work/fork"
  cd "$work/fork"
  git fetch -q --no-tags "https://github.com/$repo.git" "$parent"
  previous=$(git log -1 --format=%H --first-parent --grep="^Upstream-Commit: $source_sha$" "$parent")
  [[ -z $previous ]] || current "Previously imported by $previous; check for a revert"
  git fetch -q --no-tags --depth=1 "https://github.com/$upstream.git" "$base" "$source_sha"
  git read-tree "$parent"
  # A revert restores the README but leaves the reverted trailer in history.
  installed=$(git show :README.md | sed -nE 's/^- CLIProxyAPI (v8\.[0-9]+\.[0-9]+):.*/\1/p')
  [[ $installed =~ ^v8\.[0-9]+\.[0-9]+$ ]] || die "Missing fork release in README"
  [[ $(gh api "repos/$upstream/commits/$installed" --jq .sha) == "$base" ]] ||
    die "Reconcile fork README and Upstream-Commit before syncing"
  git diff --binary "$base" "$source_sha" -- . ':(exclude).github' ':(exclude)assets' \
    ':(exclude)README*.md' ':(exclude)AGENTS.md' ':(exclude)CLAUDE.md' \
    ':(exclude)console' ':(exclude)lefthook.yml' > "$work/delta"
  if [[ -s $work/delta ]]; then
    git apply --cached --3way --whitespace=nowarn "$work/delta" ||
      die "Resolve $tag against Gatewai manually; baseline $base"
  fi
  git show :README.md | sed -E "/CLIProxyAPI/ s/v8\\.[0-9]+\\.[0-9]+/$tag/g" > "$work/readme"
  git update-index --cacheinfo "100644,$(git hash-object -w "$work/readme"),README.md"
  title="build: sync CLIProxyAPI $tag"
  message="Upstream-Commit: $source_sha"
}

prepare() {
  local parent source_sha title message tree
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  parent=$(gh api "repos/$repo/commits/main" --jq .sha)
  [[ $parent =~ ^[a-f0-9]{40}$ ]] || die "Invalid main revision"
  local open
  open=$(gh api --paginate "repos/$repo/pulls?base=main&per_page=100" \
    --jq ".[] | select(.head.repo.full_name==\"$repo\" and (.head.ref | startswith(\"$branch-\"))) | .html_url")
  [[ -z $open ]] || current "Waiting for $open"
  [[ $parent == "$GITHUB_SHA" ]] || current "Superseded checkout"
  prepare_fork
  tree=$(git write-tree)
  [[ $tree != "$(git rev-parse "$parent^{tree}")" ]] || die "Empty update"
  # createCommitOnBranch signs regular files. Refuse changes it cannot represent.
  git diff --cached --no-renames --raw --no-abbrev "$parent" > "$work/files"
  while read -r old new _ blob status path; do
    [[ $path =~ ^[a-zA-Z0-9_./@+-]+$ && $old =~ ^:(000000|100644)$ && $new =~ ^(000000|100644)$ ]] ||
      die "Review non-regular file or unusual path manually"
    if [[ $status == D ]]; then
      jq -cn --arg path "$path" '{path:$path}'
    else
      git cat-file blob "$blob" | base64 | tr -d '\n' | jq -Rsc --arg path "$path" '{path:$path,contents:.}'
    fi
  done < "$work/files" > "$work/changes"
  jq -s --arg parent "$parent" --arg tree "$tree" --arg title "$title" --arg source "$source_sha" \
    --arg message "$message" \
    '{parent:$parent,tree:$tree,source:$source,title:$title,message:$message,
      files:{additions:map(select(has("contents"))),deletions:map(select(has("contents")|not))}}' \
    "$work/changes" > "$plan"
  echo "changed=true" >> "$GITHUB_OUTPUT"
}

# Respect decisions on legacy import PRs, even after branch deletion.
# Each abandoned base gets a fresh ref; never force an existing one.
select_branch() {
  local source=$branch query="" i pr refs status
  local heads=("$branch" "$branch-retry-1" "$branch-retry-2" "$branch-retry-3")
  for i in "${!heads[@]}"; do
    query+=" p$i:pullRequests(first:10,baseRefName:\"main\",headRefName:\"${heads[$i]}\"){nodes{url headRepository{nameWithOwner}} pageInfo{hasNextPage}}"
  done
  pr=$(gh api graphql -f query="query{repository(owner:\"uinaf\",name:\"${repo#*/}\"){$query}}" \
    --jq ".data.repository[] | if .pageInfo.hasNextPage then error(\"Review matching heads\") else .nodes[] | select(.headRepository.nameWithOwner==\"$repo\") | .url end")
  [[ -z $pr ]] || current "Already proposed: $pr"
  refs=$(gh api "repos/$repo/git/matching-refs/heads/$source")
  for branch in "${heads[@]}"; do
    ref=$(jq -r --arg name "refs/heads/$branch" '.[] | select(.ref==$name) | .object.sha' <<< "$refs")
    if [[ -z $ref || $ref == "$parent" ]]; then return; fi
    # A signed update on the current base must pass the exact tree check.
    # A stale empty ref is itself an ancestor of main.
    status=$(gh api "repos/$repo/compare/$ref...$parent" --jq .status)
    case $status in
      behind) return ;;
      ahead|diverged) continue ;;
      *) die "Check existing $repo:$branch before retrying" ;;
    esac
  done
  die "Review stranded $repo:$source branches before retrying"
}

publish() {
  local parent tree head ref url run
  parent=$(jq -er .parent "$plan")
  tree=$(jq -er .tree "$plan")
  [[ $parent == "$GITHUB_SHA" ]] || die "Unexpected base"
  branch="$branch-$(jq -er .source "$plan")"
  [[ $(gh api "repos/$repo/commits/main" --jq .sha) == "$parent" ]] || current "Main moved; retry next run"
  select_branch
  if [[ -z $ref ]]; then
    gh api "repos/$repo/git/refs" -f ref="refs/heads/$branch" -f sha="$parent" --silent
    ref=$parent
  fi
  if [[ $ref == "$parent" ]]; then
    ref=$(jq --arg repo "$repo" --arg branch "$branch" '{
      query:"mutation($input:CreateCommitOnBranchInput!){createCommitOnBranch(input:$input){commit{oid}}}",
      variables:{input:{branch:{repositoryNameWithOwner:$repo,branchName:$branch},
        expectedHeadOid:.parent,message:{headline:.title,body:.message},fileChanges:.files}}}' "$plan" |
      gh api graphql --input - --jq .data.createCommitOnBranch.commit.oid)
  fi
  head=$(gh api "repos/$repo/commits/$ref")
  jq -e --slurpfile plan "$plan" --arg tree "$tree" --arg base "$parent" '
    .commit.tree.sha == $tree and [.parents[].sha] == [$base] and .commit.verification.verified and
    .author.id == 41898282 and .commit.message == ($plan[0].title + "\n\n" + $plan[0].message)
  ' <<< "$head" >/dev/null || die "Check existing $repo:$branch before retrying"
  [[ $(gh api "repos/$repo/commits/main" --jq .sha) == "$parent" ]] || current "Main moved; retry next run"
  url=$(gh workflow run verify.yml --repo "$repo" --ref "$branch")
  run=${url##*/}
  [[ $run =~ ^[0-9]+$ ]] || die "Missing verification run"
  echo "$url"
  gh run watch "$run" --repo "$repo" --exit-status --interval 15
  gh api "repos/$repo/actions/runs/$run" | jq -e --arg sha "$ref" '
    .head_sha == $sha and .event == "workflow_dispatch" and .path == ".github/workflows/verify.yml"
    and .conclusion == "success"' >/dev/null
  gh api "repos/$repo/actions/runs/$run/jobs" | jq -e '
    any(.jobs[]; .name == "verify" and .conclusion == "success")' >/dev/null
  # GitHub excludes workflow_dispatch job checks from branch rules.
  gh api "repos/$repo/statuses/$ref" -f context=verify -f state=success -f target_url="$url" --silent
  [[ $(gh api "repos/$repo/commits/main" --jq .sha) == "$parent" ]] || current "Main moved; retry next run"
  gh api "repos/$repo/git/refs/heads/main" -X PATCH -f sha="$ref" -F force=false --silent
  [[ $(gh api "repos/$repo/commits/main" --jq .sha) == "$ref" ]] || die "Check promoted revision"
  if [[ $(gh api "repos/$repo/git/ref/heads/$branch" --jq .object.sha) == "$ref" ]]; then
    gh api "repos/$repo/git/refs/heads/$branch" -X DELETE
  fi
  # This push starts no workflow, so refresh the Go cache for pull requests here.
  gh workflow run go-cache.yml --repo "$repo" --ref main >/dev/null ||
    echo "::warning::Go cache not refreshed; start go-cache.yml by hand" >&2
}

case $1 in
  plan) prepare ;;
  publish) publish ;;
  *) die "Expected plan or publish" ;;
esac
