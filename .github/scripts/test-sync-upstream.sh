#!/usr/bin/env bash
set -euo pipefail

sync=$PWD/.github/scripts/sync-upstream.sh
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export GIT_CONFIG_GLOBAL=$work/config RUNNER_TEMP=$work calls=$work/calls
export GITHUB_REPOSITORY=uinaf/gatewai LATEST MODELS RESULT MOVED REFUSED LOSES
git config --global user.name test
git config --global user.email test@example.org
git config --global "url.file://$work/upstream.insteadOf" https://github.com/router-for-me/CLIProxyAPI.git

release() {
  git add .
  git commit -qm "$1"
  git tag "$1"
}
git init -q -b main "$work/upstream"
cd "$work/upstream"
mkdir -p .github catalog internal/registry/models
printf '%s\n' one two three four five six seven > proxy.go
echo old > removed.go
echo upstream > internal/registry/models/models.json
release v8.1.1
sed -i.bak 's/^seven$/SEVEN/' proxy.go
rm removed.go proxy.go.bak
echo new > 'added file.go'
echo upstream-2 > internal/registry/models/models.json
echo workflow > .github/theirs.yml
echo 'echo upstream code ran' > catalog/refresh.sh
release v8.1.2
sed -i.bak 's/^one$/UPSTREAM/' proxy.go
rm proxy.go.bak
release v8.1.3
git tag v9.0.0
old=$(git rev-parse v8.1.1) new=$(git rev-parse v8.1.2)

# The fork changed the first line and keeps its own catalog.
git clone -q "$work/upstream" "$work/fork"
cd "$work/fork"
git checkout -q v8.1.1
sed -i.bak 's/^one$/OURS/' proxy.go
rm proxy.go.bak
mkdir -p catalog/models
# shellcheck disable=SC2016 # The script expands it.
echo 'echo "${MODELS:-merged}" > catalog/models/models.json' > catalog/refresh.sh
echo merged > catalog/models/models.json
echo '- CLIProxyAPI v8.1.1: [English](https://example.org/v8.1.1/README.md)' > README.md
git add .
git commit -qm $'fork\n\nUpstream-Commit: '"$old"
git tag fork
base=$(git rev-parse HEAD)
export base

# GitHub: builds the commit from the request, as the real API does.
gh() {
  case "$*" in
    *releases/latest*) echo "$LATEST"; return ;;
    *"repos/uinaf/gatewai/actions/runs/42 "*) echo "${RESULT/COMMIT/$(cat "$RUNNER_TEMP/commit")}"; return ;;
    *git/ref/heads/main*) cat "$RUNNER_TEMP/main"; return ;;
  esac
  echo "$*" | sed -E "s|repos/uinaf/gatewai/||; s| --repo uinaf/gatewai||; s|$RUNNER_TEMP/||; s| --jq .*||" >> "$calls"
  case "$*" in
    *graphql*)
      (
        export GIT_INDEX_FILE=$RUNNER_TEMP/index
        git read-tree "$base"
        input=$RUNNER_TEMP/commit.json
        jq -r '.variables.input.fileChanges.deletions[].path' "$input" | while IFS= read -r path; do
          git update-index --force-remove "$path"
        done
        jq -r '.variables.input.fileChanges.additions[] | "\(.contents) \(.path)"' "$input" |
          while read -r contents path; do
            if [[ $path == "$LOSES" ]]; then continue; fi
            git update-index --add --cacheinfo "100644,$(base64 -d <<< "$contents" | git hash-object -w --stdin),$path"
          done
        tree=$(git write-tree)
        jq -r '.variables.input.message | "\(.headline)\n\n\(.body)"' "$input" |
          git commit-tree "$tree" -p "$base" > "$RUNNER_TEMP/commit"
        echo "$(cat "$RUNNER_TEMP/commit") $tree"
      ) ;;
    "workflow run verify.yml"*) echo https://github.com/uinaf/gatewai/actions/runs/42 ;;
    *"-X PATCH"*heads/main*)
      if [[ -n $REFUSED ]]; then return 1; fi
      if [[ -n $MOVED ]]; then echo moved > "$RUNNER_TEMP/main"; return 1; fi
      cp "$RUNNER_TEMP/commit" "$RUNNER_TEMP/main" ;;
  esac
}
export -f gh

good='COMMIT workflow_dispatch .github/workflows/verify.yml success'
run() {
  git reset -q --hard fork
  git clean -qfd
  echo "$base" > "$work/main"
  : > "$calls"
  bash "$sync" > "$work/log" 2> "$work/stderr"
}
# A failure is one line that says why, and main stays as it was.
fails() {
  if run; then echo "Expected a failure: $1" >&2; exit 1; fi
  diff -u <(echo "::error::$1") "$work/log"
  diff -u <(echo "$base") "$work/main"
}
unchanged() { run && diff -u /dev/null "$calls"; }
has() { grep -F -- "$1" "$calls" > /dev/null; }
MODELS='' RESULT=$good MOVED='' REFUSED='' LOSES=''

# A clean release keeps our line, takes theirs, leaves our own paths alone and reaches main after Verify.
LATEST=v8.1.2 run
commit=$(cat "$work/commit")
diff -u - "$calls" << EOF
api git/refs -f ref=refs/heads/sync/cliproxyapi -f sha=$base --silent
api graphql --input commit.json
workflow run verify.yml --ref sync/cliproxyapi
run watch 42 --interval 15
api statuses/$commit -f context=verify -f state=success -f target_url=https://github.com/uinaf/gatewai/actions/runs/42 --silent
api -X PATCH git/refs/heads/main -f sha=$commit -F force=false --silent
api -X DELETE git/refs/heads/sync/cliproxyapi
workflow run release.yml --ref main
workflow run go-cache.yml --ref main
EOF
diff -u <(printf '%s\n' 'M README.md' 'A added file.go' 'M internal/registry/models/models.json' 'M proxy.go' 'D removed.go') \
  <(git diff --name-status "$base" "$commit" | tr '\t' ' ')
diff -u <(printf '%s\n' OURS two three four five six SEVEN) <(git show "$commit:proxy.go")
git show "$commit:README.md" | grep -F 'v8.1.2: [English](https://example.org/v8.1.2/README.md)' > /dev/null
test "$(git log -1 --format=%B "$commit")" = $'build: sync CLIProxyAPI v8.1.2\n\nUpstream-Commit: '"$new"

# The next import finds its baseline in that commit.
git tag -f imported "$commit" > /dev/null
git reset -q --hard imported
LATEST=v8.1.2 bash "$sync" | grep -Fx 'Already at v8.1.2 with the current models' > /dev/null

# A reverted release does not come back. Newer models still do.
git revert --no-edit imported > /dev/null
git tag -f fork > /dev/null
LATEST=v8.1.2 unchanged
LATEST=v8.1.2 MODELS=newer run
has 'workflow run release.yml'
grep -Fx 'build: update the model catalog' <(git log -1 --format=%B "$(cat "$work/commit")") > /dev/null
git tag -f fork "$base" > /dev/null

LATEST=v8.1.1 unchanged
# A withdrawn release never brings back an older one.
LATEST=v8.1.0 unchanged

LATEST=v8.1.3 fails 'v8.1.3 conflicts with our changes. Import it by hand: proxy.go'
diff -u /dev/null "$calls"
LATEST=v9.0.0 fails 'v9.0.0 is a new major version. Import it by hand.'

# Only a green run of this commit, this workflow and this event gets the status.
for RESULT in "${good/success/failure}" "${good/COMMIT/other}" "${good/verify.yml/release.yml}" "${good/workflow_dispatch/push}"; do
  LATEST=v8.1.2 fails "Verify did not pass for \"build: sync CLIProxyAPI v8.1.2\". The commit is on sync/cliproxyapi: https://github.com/uinaf/gatewai/actions/runs/42"
  if has statuses/ || has 'X DELETE'; then exit 1; fi
done
RESULT=$good

LATEST=v8.1.2 LOSES='added file.go' fails 'GitHub could not store every file of "build: sync CLIProxyAPI v8.1.2". Import it by hand.'
LATEST=v8.1.2 REFUSED=1 run && exit 1
grep '^::error::GitHub refused to move main to ' "$work/log" > /dev/null
LATEST=v8.1.2 MOVED=1 run
grep -Fx 'main moved during the tests. The next run tries again.' "$work/log" > /dev/null
has 'X DELETE'
if has release.yml; then exit 1; fi

# Yesterday's branch goes, but never a person's work.
left() {
  git update-ref refs/remotes/origin/sync/cliproxyapi "$(GIT_AUTHOR_NAME=$1 GIT_COMMITTER_NAME=$2 \
    git commit-tree 'fork^{tree}' -p fork -m left)"
}
left 'github-actions[bot]' GitHub
LATEST=v8.1.2 run
test "$(head -1 "$calls")" = 'api -X DELETE git/refs/heads/sync/cliproxyapi'
left Someone GitHub
LATEST=v8.1.2 fails 'Someone is working on sync/cliproxyapi. Merge or delete it first.'
diff -u /dev/null "$calls"
