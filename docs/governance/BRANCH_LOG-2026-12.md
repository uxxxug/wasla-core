# Branch triage log — WASLA Core, 2026-12-12

Method: `git fetch --prune`; for every remote branch except `main`, count commits
not reachable from `origin/main` (`git rev-list --count origin/main..B`), patch
equivalence (`git cherry origin/main B`, "+" = no equivalent patch on main), the
PR that carried it (`gh pr list --state all`), and for squash-merged PRs whether
the branch head equals the PR head. Base: `origin/main` = `d067d84`.

Result: **43 remote branches, 0 with content missing from main.** 34 are fully
reachable from main; 6 were squash-merged (their unique SHAs are the pre-squash
commits of a merged PR); 3 are Dependabot PRs closed unmerged whose bumps are
already on main through later PRs (`actions/setup-node` v7.2.0 pinned by SHA,
`pg` ^8.23.1, `typescript` ^7.0.2). Nothing needed porting. Decision for all:
delete the remote branch (history stays in the merged PRs and in `main`).

| Branch | Commits not on main | Unique patches (`git cherry` +) | PR | Evidence | Decision |
|---|---|---|---|---|---|
| `chore/m46-fix-test-count` | 0 | 0 | #50 merged | fully contained in main (every commit reachable) | delete |
| `ci/consumer-compat-market` | 0 | 0 | #95 merged | fully contained in main (every commit reachable) | delete |
| `ci/integrity-1.2.1-step2` | 2 | 1 | #100 merged | branch head == the merged PR's head; the PR was squash-merged as `aa3941c` on main, so the unique SHAs carry no content missing from main | delete |
| `ci/integrity-1.2.2-step1` | 0 | 0 | #101 merged | fully contained in main (every commit reachable) | delete |
| `ci/integrity-1.2.2-step2` | 0 | 0 | #102 merged | fully contained in main (every commit reachable) | delete |
| `ci/pin-actions-to-sha` | 5 | 5 | #85 merged | branch head == the merged PR's head; the PR was squash-merged as `13348cd` on main, so the unique SHAs carry no content missing from main | delete |
| `ci/pin-actions-to-sha-gates` | 4 | 3 | #86 merged | branch head == the merged PR's head; the PR was squash-merged as `9c9efc2` on main, so the unique SHAs carry no content missing from main | delete |
| `ci/pin-gate-workflows-actions-v7` | 0 | 0 | #96 merged | fully contained in main (every commit reachable) | delete |
| `ci/pin-integrity-1.2.1-step1` | 1 | 0 | #99 merged | branch head == the merged PR's head; the PR was squash-merged as `a4caaea` on main, so the unique SHAs carry no content missing from main | delete |
| `ci/upgrade-gate-workflows-actions-v7` | 0 | 0 | #97 merged | fully contained in main (every commit reachable) | delete |
| `contracts/move-pro-account-links-client` | 0 | 0 | #110 merged | fully contained in main (every commit reachable) | delete |
| `contracts/registry-compat-gate` | 0 | 0 | #104 merged | fully contained in main (every commit reachable) | delete |
| `contracts/retire-adr0027-pin-waivers` | 0 | 0 | #109 merged | fully contained in main (every commit reachable) | delete |
| `core/review-fixes` | 0 | 0 | #106 merged | fully contained in main (every commit reachable) | delete |
| `dependabot/docker/node-26-bookworm-slim` | 4 | 2 | #72 merged | branch head == the merged PR's head; the PR was squash-merged as `9642fb3` on main, so the unique SHAs carry no content missing from main | delete |
| `dependabot/github_actions/actions/setup-node-7` | 1 | 1 | #73 closed | PR closed unmerged; change already on main by a later PR (setup-node v7.2.0 pinned, pg ^8.23.1, typescript ^7.0.2 all present on main) | delete |
| `dependabot/npm_and_yarn/npm-minor-patch-5f1949c804` | 1 | 1 | #75 closed | PR closed unmerged; change already on main by a later PR (setup-node v7.2.0 pinned, pg ^8.23.1, typescript ^7.0.2 all present on main) | delete |
| `dependabot/npm_and_yarn/types/node-26.6.11` | 0 | 0 | #76 merged | fully contained in main (every commit reachable) | delete |
| `dependabot/npm_and_yarn/typescript-7.0.2` | 1 | 1 | #78 closed | PR closed unmerged; change already on main by a later PR (setup-node v7.2.0 pinned, pg ^8.23.1, typescript ^7.0.2 all present on main) | delete |
| `dependabot/npm_and_yarn/vitest-5.1.2` | 0 | 0 | #77 merged | fully contained in main (every commit reachable) | delete |
| `deps/pg-8.23.1-typescript-7` | 0 | 0 | #98 merged | fully contained in main (every commit reachable) | delete |
| `docs/adr-0022-integration-through-core` | 0 | 0 | #55 merged | fully contained in main (every commit reachable) | delete |
| `docs/core-state-reverify-20261208` | 0 | 0 | #90 merged | fully contained in main (every commit reachable) | delete |
| `docs/hosting-readiness` | 0 | 0 | #56 merged | fully contained in main (every commit reachable) | delete |
| `docs/move-repository-reference` | 0 | 0 | #91 merged | fully contained in main (every commit reachable) | delete |
| `docs/roadmap-tool-registry` | 0 | 0 | #93 merged | fully contained in main (every commit reachable) | delete |
| `docs/stage-0-architecture` | 0 | 0 | #62 merged | fully contained in main (every commit reachable) | delete |
| `feat/i1-identity-link` | 3 | 0 | #59 merged | branch head == the merged PR's head; the PR was squash-merged as `a595148` on main, so the unique SHAs carry no content missing from main | delete |
| `feat/identity-public-handle` | 0 | 0 | #54 merged | fully contained in main (every commit reachable) | delete |
| `feat/m46-oldest-age-gauges` | 0 | 0 | #48 merged | fully contained in main (every commit reachable) | delete |
| `feat/tool-registry-contract` | 0 | 0 | #92 merged | fully contained in main (every commit reachable) | delete |
| `feat/trust-module` | 0 | 0 | #60 merged | fully contained in main (every commit reachable) | delete |
| `gate/doc-gate-integrity` | 0 | 0 | #67 merged | fully contained in main (every commit reachable) | delete |
| `gate/verifier-anchor-step1` | 0 | 0 | #87 merged | fully contained in main (every commit reachable) | delete |
| `gate/verifier-anchor-step1b` | 0 | 0 | #88 merged | fully contained in main (every commit reachable) | delete |
| `gate/verifier-anchor-step2` | 0 | 0 | #89 merged | fully contained in main (every commit reachable) | delete |
| `governance/alerts-register` | 0 | 0 | #82 merged | fully contained in main (every commit reachable) | delete |
| `hosting/close-h1-h4` | 0 | 0 | #57 merged | fully contained in main (every commit reachable) | delete |
| `hosting/pool-error-survival` | 0 | 0 | #58 merged | fully contained in main (every commit reachable) | delete |
| `identity/account-links` | 0 | 0 | #108 merged | fully contained in main (every commit reachable) | delete |
| `money/provider-payments` | 0 | 0 | #105 merged | fully contained in main (every commit reachable) | delete |
| `registry/market-consumer-truth` | 0 | 0 | #107 merged | fully contained in main (every commit reachable) | delete |
| `runtime/relay-workers` | 0 | 0 | #61 merged | fully contained in main (every commit reachable) | delete |
