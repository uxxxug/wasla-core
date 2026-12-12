#!/usr/bin/env bash
# Negative tests for scripts/check-roadmap.mjs on a throw-away git repository.
# The PR #119 push run 49003200272 failed this gate deterministically (a
# follow-up commit changed .github/workflows/ci.yml without ROADMAP.md); these
# cases pin the gate's behaviour so it neither flakes nor silently skips.
set -euo pipefail
script="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/check-roadmap.mjs"
repo="$(mktemp -d)"; trap 'rm -rf "$repo"' EXIT
cd "$repo"
g() { git -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false "$@" >/dev/null; }
g init -q -b main
mkdir -p src .github/workflows
echo a > src/a.ts; echo r > ROADMAP.md; g add -A; g commit -qm base
git update-ref refs/remotes/origin/main HEAD
base="$(git rev-parse HEAD)"
g checkout -qb feature
echo b > src/a.ts; echo r2 > ROADMAP.md; g commit -qam "impl + roadmap"
good="$(git rev-parse HEAD)"
echo c > .github/workflows/ci.yml; g add -A; g commit -qm "workflow only"
bad="$(git rev-parse HEAD)"
echo d > docs.md; g add -A; g commit -qm "docs only"
docs="$(git rev-parse HEAD)"

pass=0
must() { # expected-exit description env/args...
  local want="$1" what="$2"; shift 2
  set +e; env "$@" node "$script" >/tmp/roadmap-selftest.log 2>&1; local got=$?; set -e
  if [[ "$got" != "$want" ]]; then echo "check-roadmap self-test FAILED: $what (exit $got, want $want)"; cat /tmp/roadmap-selftest.log; exit 1; fi
  pass=$((pass + 1))
}
must 0 "implementation + ROADMAP in one push"           BASE_SHA="$base" HEAD_SHA="$good"
must 1 "workflow change without ROADMAP (run 49003200272)" BASE_SHA="$good" HEAD_SHA="$bad"
must 0 "docs-only push"                                  BASE_SHA="$bad" HEAD_SHA="$docs"
must 0 "whole PR against its base"                        BASE_SHA="$base" HEAD_SHA="$docs"
must 0 "new branch (before=000…) uses merge-base: ok"     CI=1 BASE_SHA=0000000000000000000000000000000000000000 HEAD_SHA="$docs"
git update-ref refs/remotes/origin/main "$good"
must 1 "new branch (before=000…) uses merge-base: missing" CI=1 BASE_SHA=0000000000000000000000000000000000000000 HEAD_SHA="$bad"
must 1 "unresolvable range in CI fails closed"            CI=1 BASE_SHA=deadbeefdeadbeefdeadbeefdeadbeefdeadbeef HEAD_SHA="$docs"
must 0 "unresolvable range locally is informational"      CI= BASE_SHA=deadbeefdeadbeefdeadbeefdeadbeefdeadbeef HEAD_SHA="$docs"
# Forced push (rebase): `before` is the old head — unfetched or not an ancestor.
# Run 49041539690 failed closed here; it must compare against the merge-base.
git update-ref refs/remotes/origin/main "$base"
must 0 "forced push, before unresolvable, branch has ROADMAP"  CI=1 PUSH_FORCED=true BASE_SHA=deadbeefdeadbeefdeadbeefdeadbeefdeadbeef HEAD_SHA="$docs"
must 1 "unresolvable before WITHOUT forced still fails closed" CI=1 PUSH_FORCED=false BASE_SHA=deadbeefdeadbeefdeadbeefdeadbeefdeadbeef HEAD_SHA="$docs"
g checkout -q -b rewritten "$base"
echo e > src/a.ts; g commit -qam "impl, no roadmap"
nort="$(git rev-parse HEAD)"
must 1 "forced push, rewritten branch lacks ROADMAP"           CI=1 PUSH_FORCED=true BASE_SHA="$docs" HEAD_SHA="$nort"
echo r3 > ROADMAP.md; g commit -qam "roadmap"
withrm="$(git rev-parse HEAD)"
must 0 "forced push, rewritten old head resolvable, ROADMAP in branch" CI=1 PUSH_FORCED=true BASE_SHA="$docs" HEAD_SHA="$withrm"
# good is an ancestor of bad: the pushed range (workflow only) is checked, not the
# merge-base range (which contains a ROADMAP change and would pass).
must 1 "forced flag does not widen a range whose before IS an ancestor" CI=1 PUSH_FORCED=true BASE_SHA="$good" HEAD_SHA="$bad"
echo "check-roadmap self-test: $pass cases"
