# ADR 0023 — Documentation in the same change is a merge gate

- **Status:** accepted (owner instruction, 2026-12-06)
- **Date:** 2026-12-06
- **Applies to:** `wasla-core`, `wasla-market`, `wasla-move-pro`, and every Wasla development
  repository added later. **Not** `waslah-move` (read-only original system).
- **Policy text:** [`docs/governance/DOCUMENTATION_RULE.md`](../governance/DOCUMENTATION_RULE.md)
- **Mechanism:** `tools/doc-gate/` (engine byte-identical across repositories; policy local)

## Context

Each repository already had a partial ledger rule: Core's `check-roadmap.mjs` (push only, any
`ROADMAP.md` edit satisfies it), Market's `require-doc-update.sh` (TASK_LOG + board), Move Pro's
`check-execution-roadmap.ts` (a STATUS row per declared item). None of them classifies a change, none
checks that the *relevant* document changed, and any markdown edit — including whitespace — satisfied
them. A contract, migration or security change could merge with only a roadmap line.

## Decision

1. The governing rule in `DOCUMENTATION_RULE.md` is binding on every contributor and agent.
2. Every development repository carries `tools/doc-gate/`: an engine that classifies changed paths
   into the shared categories, requires the documents mapped to each category, rejects formal edits
   (whitespace, markdown noise, hidden comments, moved lines, filler, deferral promises), checks
   relevance where a name is derivable (an event schema requires a catalog line naming the event),
   and requires a truthful declaration block in the PR description.
3. Exemptions exist only for `internal` and `tests`, with a specific, size-bounded justification.
   Owner overrides require a label applied by a named approver **and** an entry in
   `docs/governance/DOC_GATE_OVERRIDES.md` in the same PR.
4. The enforcing job runs on `pull_request_target` with engine and policy from the base branch, and
   publishes the commit status `doc-gate`, required by the default-branch ruleset with no bypass actors
   and with pull requests mandatory.
5. The engine changes in Core first, then is copied verbatim; `ENGINE.sha256` proves it.

## Consequences

- Every PR — including Dependabot's — must carry its documentation; automated dependency PRs need a
  human to add the supply-chain record before merge.
- A defect in the gate blocks merges until fixed through a PR judged by the existing gate, or until the
  owner edits the ruleset (an audited settings change). This is accepted: fail-closed is the point.
- Residual risk, stated: a contributor with write access could add another workflow that publishes a
  status named `doc-gate`. That change is itself visible as `gates` in the diff; personal-account
  repositories have no "required workflows" to prevent it technically.

## Amendment — 2026-12-06: `pull_request`, not `pull_request_target`

Point 4 of the decision is superseded. The first enforcing run on wasla-core#64 ended in
`startup_failure`: GitHub blocks `pull_request_target` by default in public repositories since
2026-12-02 unless an Actions event policy allows it, and Market's workflow supply-chain guard forbids
the trigger outright. Rather than open an event-policy exception, the enforcing job now runs on
`pull_request` with read-only permissions and no secrets, loads the engine and policy from the base
branch with `git show`, and is itself the required check `doc-gate` in the default-branch ruleset
(no bypass actors, pull requests mandatory). The stated residual risk becomes: a PR that edits the
workflow file runs its edited copy; it is classified `gates` and visible in review.

## Amendment 2 — 2026-12-06: independent verifier `doc-gate-integrity`

The residual risk of Amendment 1 (a PR that edits, deletes or impersonates the gate workflow judges
itself) is closed for the PR route by a second, independent check:

- `.github/workflows/doc-gate-integrity.yml` runs on `workflow_run` (after the workflow named `doc-gate`
  completes). GitHub runs `workflow_run` workflows from the default branch, so the verifier that judges a
  PR cannot be changed by that PR. It checks out the default branch only and reads the PR head as data.
- `tools/doc-gate/integrity.mjs` (byte-identical across repositories, `INTEGRITY.sha256`) requires that the
  gate workflow in effect has a SHA-256 listed in `tools/doc-gate/WORKFLOW_PINS.json` on the base branch;
  that no other workflow names a job like a protected check or requests `statuses`/`checks` write or
  `write-all`; and that the latest `doc-gate` / `doc-gate-selftest` check runs on the head SHA come from a
  `pull_request` run of the pinned path and succeeded. It publishes the check run `doc-gate-integrity`.
- The default-branch rulesets require `doc-gate-integrity`, and every required check's source is pinned to
  the GitHub Actions app (`integration_id` 15368), so a commit status set with a personal token cannot
  satisfy any required check. Before/after JSON and the probe evidence: `docs/governance/RULESET_HISTORY.md`.
- Changing a pinned workflow takes two PRs: pre-approve the new hash, then change the file.

Options rejected (details in `DOCUMENTATION_RULE.md` §4.1): push-ruleset `file_path_restriction`
(private/internal repositories on Team/Enterprise only); ruleset `workflows` / required workflows
(organization/enterprise rulesets only — `uxxxug` is a personal user account); code-owner review (the only
identity cannot approve its own PRs, so it would block every workflow change without a second account);
required deployments (created by a PR-controlled workflow, approved by the same identity).

Residual risk, stated: one GitHub identity is shared by the owner and all agents; an admin can still
edit rulesets or pre-approve a hash on purpose (visible and audited), and a PR carrying explicit attack
code with `checks: write` could race the verifier after being flagged. Closing these needs an owner
decision: a second GitHub account as code owner, a dedicated GitHub App as the pinned source, or an
organization with required workflows.
