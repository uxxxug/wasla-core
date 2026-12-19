# Consumer pins (audit F-07, step 2/2)

CORE CI checks out its consumers (Market, Move Pro, Trust and Tools) to test itself against them:

| Where | Consumer | Job |
|---|---|---|
| `.github/workflows/ci.yml` | `waslah-app/market` | Consumer compatibility (wasla-market core-e2e) |
| `.github/workflows/ci.yml` | `waslah-app/trust`, `waslah-app/tools` | Cross-repo integration stack |
| `.github/workflows/contract-registry.yml` | all four | Contract registry matches all five repositories |

Until 2026-12-18 every one of these took the consumer's **default branch**, so a merge in
another repository could turn CORE main red without any CORE commit. That happened on 2026-12-17:
tools#34 and move-pro#81 merged, and CORE main failed the registry and the stack jobs (fixed by
#170 and by the evidence-store opt-out). Since step 2 of F-07, each consumer is checked out at a
**full 40-character commit SHA**, on a line marked `# consumer-pin: <repo>`. One repo has one pin
everywhere.

## The gate

`node scripts/consumer-pins.mjs --check` runs in the **Action pins (SHA)** job (required check
"Action pins"), after `--self-test`. It fails when:

- a `repository: waslah-app/<repo>` checkout has no `ref:`, or its `ref:` is a branch, a tag, a
  short SHA, or lacks the `# consumer-pin: <repo>` marker;
- a workflow clones a consumer with `git clone` (that takes a branch);
- one repo is pinned to two different commits;
- `contract-registry.yml` lacks the `PIN_<repo>` for one of the four.

The self-test feeds the checker one good checkout and each bad shape above. Each bad shape must be
rejected and the good one accepted.

## When to move a pin

Move a consumer's pin in a CORE PR **after every merge to that consumer's main that CORE CI
exercises**:

- any change to Market's `packages/core-client`, `scripts/ci/core-e2e/` or delivery integration tests;
- any change to Trust or Tools that starts, configures or answers the integration stack;
- any change in any consumer that adds, removes or moves a reference to a CORE route, event or
  contract (the registry's X1–X4).

When in doubt, move it: a pin PR that changes nothing is cheap, and a stale pin hides drift.
Before a CORE release, all four pins must be current (`--drift` reports `current` for each).

## How

```sh
node scripts/consumer-pins.mjs --drift                 # pinned vs. each default branch, with compare URLs
node scripts/consumer-pins.mjs --update tools          # move one pin to that repo's default-branch head
node scripts/consumer-pins.mjs --update                # move all four
node scripts/consumer-pins.mjs --set trust=<full-sha>  # move to a specific commit
node scripts/consumer-pins.mjs --check
node scripts/consumer-pins.mjs --checkout-heads <dir>  # informational nightly step only (see below)
```

Then open a CORE PR (category `gates`). Its description names each old SHA, new SHA and compare
URL, and the consumer PRs it takes in. Review and merge it like any other PR: the reviewer approves
the head, and the required checks run against the new pins. Those checks are where a consumer's
change first meets CORE. If they fail, the consumer change is fixed in the consumer, or CORE adapts
in the same PR. Main is never left red.

The pins are literal SHAs in the workflows, not values read at run time, so the commit each run
used can be read from the workflow file at the run's own commit.

## Noticing a pin that is behind

Since the pins, the gating registry step sees only the pinned commits, so a consumer merge goes
unnoticed until somebody moves its pin (review on #172). The nightly and manual runs of
`contract-registry.yml` add two informational steps:

1. `--drift --annotate` writes a `::warning::` for each pin that is behind its default branch,
   with the command that moves it, and puts the table in the run summary.
2. The registry check against each consumer's default-branch head, fetched by SHA through
   `--checkout-heads <dir>`. The step is `continue-on-error`, so a failure there shows what moving
   the pin would break, and the run is still not red. A failure is not silent (round-6 review):
   the step says which part failed (checkout or registry check), emits a `::warning::` annotation,
   and adds a "Registry check against default branches" section to the run summary. On success
   that section says `passed`.

Neither step gates, and neither runs on push or PR. The workflows themselves still may not clone a
consumer by branch; `--checkout-heads` is the one route to a head, and it is used only there.

## Pinning to an open consumer PR head

When a CORE PR changes a contract a consumer vendors byte for byte (registry X3) or calls, the
consumer's matching PR is not merged yet, so its default branch cannot satisfy the check. The CORE
PR may then pin that consumer to the consumer PR's head commit (`--set repo=<full-sha>`), naming
the consumer PR in its description. Before the CORE PR merges, the consumer PR merges first and the
pin moves to the consumer's merge commit, so main never points at an unmerged commit. First use:
CORE #178 pins Move Pro to move-pro#94 (`core-v1.yaml` at B-42), 2026-12-19.

After the temporary pin, move it to the consumer's merge commit in the next CORE pin PR. That PR
must be the one right after the consumer merges. CORE #178 merged while Move Pro was pinned to `6f327d77`, the
pre-merge head of move-pro#94 and now an ancestor of its main. The round-23 pin PR (2026-12-19) moved it to the
merge commit `71183839`.

## Not covered

- A consumer merge that breaks the registry first fails in the PR that moves the pin. Before that,
  it appears only in the nightly informational steps above, not on CORE main.
- Pins in Market, Move Pro, Trust and Tools that point at CORE (their `CORE_SHA` /
  `schemas/PIN.json`) are those repos' own and are checked by X4, not here.
