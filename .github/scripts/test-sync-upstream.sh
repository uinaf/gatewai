#!/usr/bin/env bash
set -euo pipefail

sync=$PWD/.github/scripts/sync-upstream.sh
export RUNNER_TEMP GITHUB_OUTPUT
RUNNER_TEMP=$(mktemp -d)
trap 'rm -rf "$RUNNER_TEMP"' EXIT
cd "$RUNNER_TEMP"
export GITHUB_OUTPUT="$PWD/output" GIT_CONFIG_GLOBAL="$PWD/config"
git config --global user.name test
git config --global user.email test@example.org
git init -q -b main source
cd source
git config --global "url.file://$PWD.insteadOf" https://github.com/router-for-me/CLIProxyAPI.git
git config --global --add "url.file://$PWD.insteadOf" https://github.com/uinaf/gatewai.git
mkdir -p .github/workflows assets
echo original > proxy.go
echo obsolete > old.go
git add .
git commit -qm base
export BASE FORK RELEASE
BASE=$(git rev-parse HEAD)
echo updated > proxy.go
echo new > new.go
git rm -q old.go
echo promo > assets/ad
echo workflow > .github/workflows/upstream.yml
git add .
git commit -qm release
RELEASE=$(git rev-parse HEAD)
git switch -q -c fork "$BASE"
echo '- CLIProxyAPI v8.1.1: test' > README.md
echo local > fork.go
git add .
git commit -qm fork
FORK=$(git rev-parse HEAD)
cd ..
export GITHUB_SHA=$FORK

gh() {
  local repo=uinaf/gatewai branch=sync/cliproxyapi-$RELEASE parent=$FORK message="Upstream-Commit: $RELEASE"
  echo "$2" >> requests
  case $2 in
    --paginate)
      [[ $* != *auto_merge* && $* == *startswith* ]] || exit 1
      [[ $3 != *state=all* ]] || exit 1
      echo "${OPEN:-}" ;;
    */gatewai/commits/main)
      if [[ -f moved ]]; then echo "$BASE"; elif [[ -f promoted ]]; then echo "$RELEASE"; else echo "$FORK"; fi ;;
    */releases/latest) echo v8.1.2 ;;
    */commits/v8.1.2) echo "$RELEASE" ;;
    */commits/v8.1.1) echo "${INSTALLED:-$BASE}" ;;
    */gatewai/commits\?*)
      local page=${2##*=}
      [[ $2 == "repos/uinaf/gatewai/commits?sha=$FORK&per_page=100&page=$page" ]] || exit 1
      case ${HISTORY:-short}:$page in
        short:1|long:2)
          jq -n --arg base "$BASE" --arg older "$RELEASE" '
            [{commit:{message:("sync\n\nUpstream-Commit: "+$base)}},
             {commit:{message:("Upstream-Commit: "+$older)}}] +
            [range(98) | {commit:{message:"older"}}]' ;;
        *:1) jq -n '[range(100) | {commit:{message:"Upstream-Commit: invalid"}}]' ;;
        missing:2) echo '[{"commit":{"message":"initial"}}]' ;;
        unavailable:2) echo "History unavailable" >&2; exit 1 ;;
        *) echo "Unexpected history page $page" >&2; exit 1 ;;
      esac ;;
    */gatewai/compare/*) echo "${STATUS:-behind}" ;;
    */compare/*) echo ahead ;;
    */matching-refs/*)
      [[ $2 == "repos/$repo/git/matching-refs/heads/$branch" ]] || exit 1
      jq -n --arg ref "${REF:-}" --arg name "refs/heads/$branch" --argjson retries "${RETRIES:-0}" \
        '[select($ref!="") | range(0;$retries+1) |
          {ref:($name + (if .==0 then "" else "-retry-\(.)" end)),object:{sha:$ref}}]' ;;
    */git/refs)
      [[ $2 == "repos/$repo/git/refs" && $* == *"ref=refs/heads/$branch${RETRY:-} -f sha=$parent"* ]] || exit 1
      echo branch >> calls ;;
    graphql)
      if [[ $4 == query=query* ]]; then
        [[ $4 == *"headRefName:\"$branch${SUFFIX:-}\""* && $4 != *'states:[OPEN]'* ]] || exit 1
        jq -n --arg url "${PREVIOUS:-}" --arg repo "$repo" \
          '{data:{repository:{p0:{nodes:[{headRepository:{nameWithOwner:$repo},url:$url},
            {headRepository:{nameWithOwner:"other/gatewai"},url:"other"}],pageInfo:{hasNextPage:false}}}}}' | jq -r "${!#}"
      elif [[ $3 == --input ]]; then
        jq -e --arg base "$parent" --arg branch "$branch${RETRY:-}" --arg repo "$repo" \
          --slurpfile plan "$RUNNER_TEMP/upstream.json" '
          .variables.input | .expectedHeadOid==$base and .branch.repositoryNameWithOwner==$repo and
          .branch.branchName==$branch and .fileChanges==$plan[0].files' > /dev/null || exit 1
        echo commit >> calls
        if [[ ${MOVE:-} ]]; then touch moved; fi
        echo "$RELEASE"
      else
        exit 1
      fi ;;
    "repos/$repo/commits/$RELEASE")
      jq -n --arg tree "$TREE" --arg base "$parent" --argjson signed "${SIGNED:-true}" --arg msg "$message" '
        {author:{id:41898282},parents:[{sha:$base}],commit:{tree:{sha:$tree},verification:{verified:$signed},
          message:("build: sync CLIProxyAPI v8.1.2\n\n"+$msg)}}' ;;
    run)
      if [[ $3 == go-cache.yml ]]; then echo cache >> calls; [[ ! ${NO_CACHE:-} ]] || return 1; fi
      echo "${URL-https://github.com/$repo/actions/runs/42}" ;;
    watch) [[ $3 == 42 ]] ;;
    */actions/runs/42)
      jq -n --arg sha "${HEAD_SHA:-$RELEASE}" '{head_sha:$sha,event:"workflow_dispatch",path:".github/workflows/verify.yml",conclusion:"success"}' ;;
    */actions/runs/42/jobs)
      jq -n --arg result "${RESULT:-success}" '{jobs:[{name:"verify",conclusion:$result}]}' ;;
    */statuses/"$RELEASE") echo status >> calls ;;
    */git/refs/heads/main)
      [[ $* == *"-X PATCH -f sha=$RELEASE -F force=false"* ]] || exit 1
      echo promote >> calls; touch promoted ;;
    */git/ref/heads/*) echo "$RELEASE" ;;
    */git/refs/heads/sync/*) [[ $* == *"-X DELETE"* ]] ;;
    *) echo "Unexpected request $2" >&2; exit 1 ;;
  esac
}
export -f gh
HISTORY=long bash "$sync" plan
test "$(grep -c '/commits?' requests)" -eq 2
plan=$RUNNER_TEMP/upstream.json
jq -e --arg sha "$RELEASE" '
  .message == ("Upstream-Commit: " + $sha) and
  (.files.additions | map(.path)) == ["README.md","new.go","proxy.go"] and
  (.files.additions[0].contents | @base64d) == "- CLIProxyAPI v8.1.2: test\n" and
  .files.deletions == [{"path":"old.go"}]' "$plan"
export TREE
TREE=$(jq -r .tree "$plan")
url=https://github.com/uinaf/gatewai/actions/runs/42
expect_publish() {
  : > requests
  bash "$sync" publish > actual
  rm -f promoted
  diff -u <(echo "$1") actual
}
expect_publish "$url"
diff -u <(printf '%s\n' branch commit status promote cache) calls
: > calls
REF=$FORK expect_publish "$url"
diff -u <(printf '%s\n' commit status promote cache) calls
: > calls
REF=$RELEASE expect_publish "$url"
diff -u <(printf '%s\n' status promote cache) calls
: > calls
NO_CACHE=1 REF=$RELEASE expect_publish "$url"
: > calls
if URL='' REF=$RELEASE bash "$sync" publish; then exit 1; fi
if HEAD_SHA=$BASE REF=$RELEASE bash "$sync" publish; then exit 1; fi
if RESULT=skipped REF=$RELEASE bash "$sync" publish; then exit 1; fi
for previous in closed merged; do
  PREVIOUS=$previous expect_publish "Already proposed: $previous"
  test "$(wc -l < requests)" -eq 2
  SUFFIX=-retry-1 PREVIOUS=$previous expect_publish "Already proposed: $previous"
  test "$(wc -l < requests)" -eq 2
done
if REF=$RELEASE TREE=wrong bash "$sync" publish; then exit 1; fi
if REF=$RELEASE SIGNED=false bash "$sync" publish; then exit 1; fi
test ! -s calls
MOVE=1 expect_publish "Main moved; retry next run"
expect_publish "Main moved; retry next run"
diff -u <(printf '%s\n' branch commit) calls
rm moved
old=$FORK
git -C source commit -qm unrelated --allow-empty
FORK=$(git -C source rev-parse HEAD)
GITHUB_SHA=$FORK
bash "$sync" plan
REF=$old STATUS=ahead RETRY=-retry-1 expect_publish "$url"
REF=$RELEASE STATUS=diverged RETRY=-retry-1 expect_publish "$url"
REF=$old STATUS=ahead RETRIES=2 RETRY=-retry-3 expect_publish "$url"
: > calls
if REF=$old STATUS=ahead RETRIES=3 bash "$sync" publish; then exit 1; fi
test ! -s calls
git -C source diff --exit-code
git -C source diff --cached --exit-code
: > "$GITHUB_OUTPUT"
RELEASE=$BASE bash "$sync" plan
OPEN=paused bash "$sync" plan > actual
diff -u <(echo 'Waiting for paused') actual
if HISTORY=long INSTALLED=$RELEASE bash "$sync" plan 2> error; then exit 1; fi
grep -q 'Reconcile fork README' error
if HISTORY=missing bash "$sync" plan 2> error; then exit 1; fi
grep -q 'Missing upstream baseline' error
if HISTORY=unavailable bash "$sync" plan 2> error; then exit 1; fi
grep -q 'History unavailable' error
test ! -s "$GITHUB_OUTPUT"
echo conflict > source/proxy.go
git -C source commit -qam conflict
FORK=$(git -C source rev-parse HEAD)
GITHUB_SHA=$FORK
if bash "$sync" plan; then exit 1; fi
test ! -s "$GITHUB_OUTPUT"
git -C source commit -qm "Upstream-Commit: $RELEASE" --allow-empty
FORK=$(git -C source rev-parse HEAD)
GITHUB_SHA=$FORK
bash "$sync" plan > actual
grep -q 'Previously imported' actual
test ! -s "$GITHUB_OUTPUT"
