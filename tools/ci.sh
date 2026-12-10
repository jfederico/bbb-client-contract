#!/bin/sh
# The CI steps, shared by .gitlab-ci.yml and .github/workflows/contract.yml. Run them locally too.
#
#   tools/ci.sh check         generated files match what the generators produce from the recorded commit
#   tools/ci.sh drift         client API changes from the recorded commit to the tip of $BBB_BRANCH
#                             (writes drift-report.md; exits 2 if anything changed)
#   tools/ci.sh conformance   the conformance suite against $BBB_URL ($BBB_SECRET for the session tests)
#
# Needs git and python3 with PyYAML; conformance needs node 22 or later.
# BBB_SOURCE: an existing bigbluebutton checkout to use instead of fetching one.
set -eu

BBB_REPO_URL=${BBB_REPO_URL:-https://github.com/bigbluebutton/bigbluebutton.git}
BBB_BRANCH=${BBB_BRANCH:-v4.0.x-develop}
SRC=${BBB_SOURCE:-.ci/bigbluebutton}
cd "$(dirname "$0")/.."

contract_commit() {
  python3 -c 'import json; print(json.load(open("schema/client-schema.json"))["provenance"]["commit"])'
}

# A blobless clone of one branch, then only the folders the generators read, at the refs they need.
fetch_source() {
  [ -n "${BBB_SOURCE:-}" ] && return 0
  if [ ! -d "$SRC/.git" ]; then
    git clone -q --filter=blob:none --no-checkout --single-branch --branch "$BBB_BRANCH" "$BBB_REPO_URL" "$SRC"
    git -C "$SRC" sparse-checkout set --no-cone /bbb-graphql-server/ /bbb-graphql-actions/src/ \
      /bbb-graphql-middleware/ /bigbluebutton-html5/imports/
  else
    git -C "$SRC" fetch -q --filter=blob:none origin "$BBB_BRANCH"  # a cached clone: bring the branch up to date
  fi
  for ref in "$@"; do
    git -C "$SRC" cat-file -e "$ref^{commit}" 2>/dev/null || git -C "$SRC" fetch -q --filter=blob:none origin "$ref"
    git -C "$SRC" -c advice.detachedHead=false checkout -q "$ref"  # brings that ref's blobs in one batch
  done
}

case "${1:-}" in
  check)
    fetch_source "$(contract_commit)"
    python3 tools/drift.py check "$SRC"
    ;;
  drift)
    fetch_source "$(contract_commit)" "origin/$BBB_BRANCH"
    python3 tools/drift.py report "$SRC" contract "origin/$BBB_BRANCH" -o drift-report.md --fail-on-change
    ;;
  conformance)
    if [ -z "${BBB_URL:-}" ]; then
      echo "BBB_URL is not set: no server to test, skipping"
      exit 0
    fi
    [ -n "${BBB_SECRET:-}" ] || echo "BBB_SECRET is not set: the session tests will be skipped"
    cd conformance && npm test
    ;;
  *)
    sed -n '2,10p' "$0"
    exit 64
    ;;
esac
