# Legacy identifiers register — WASLA Core

Current names: **WASLA**, **WASLA Core**, **WASLA Market** (formerly SkyOSV10),
**WASLA Move Pro** (formerly Ceezr), **WASLA Trust**, **WASLA Tools**.
`uxxxug/waslah-move` is the archived old Move project, not a product.

User-facing text, docs, ADRs and plans in this repository use the current names.
The identifiers below still carry a former or short name on purpose: renaming
them would break a byte-matched fixture, an applied migration, a credential, a
stored row or a published contract. Each one is assessed; none is user-facing.

| Identifier | Where | Why it stays | Impact of renaming | Plan |
|---|---|---|---|---|
| `service_name` / `system` = `wasla-move` | account links (`account_link.system` check constraint), service credentials, `contracts/registry.json` parties, event `producer` values `move` / `move.*` event names | Stored in rows and in issued credentials; event type names are published contract identifiers | Every Move Pro credential, stored link and inbox row would need migration; consumers' pinned contracts would break | Keep. It denotes WASLA Move Pro. A rename would be a v2 contract with expand-and-contract. |
| Event names `move.job.*`, `move.payment.provider_*` | `contracts/events/` | Published v1 contract names | Breaking for producers/consumers | Keep (ADR 0030). `move.identity.linked` and `core.identity.linked` were **removed** on 2026-12-19 (owner decision §6.2, ADR 0037). |
| `identity.legacy_id`, `identity.source_system` (columns) | migration 0001; retired by migration 0037 | Rows written before 2026-12-19 hold MOVE keys and the creating product: historical record, and dropping a column is irreversible | none at runtime: no code reads them; every write stores `NULL` / `'wasla-core'`; `identity_legacy_idx` dropped | Keep as history (ADR 0037). Deleting the historical values is a data-minimisation decision for the owner. |
| `organization.source_system`, `organization.legacy_id`, `organization_legacy_idx` | `src/modules/organization`, `bootstrap:organization` | Idempotency key of the organization bootstrap (`source_system = 'bootstrap'`); not a legacy-identity bridge | Re-running the bootstrap would create a second organization | Keep (ADR 0037 "What is kept"). |
| `reputation_signal.source_system` | `src/modules/reputation` | The producing product of a rating signal, part of its natural key; not a legacy-identity bridge | Stored signal keys would change | Keep (ADR 0037 "What is kept"). |
| Comment "ceezr / MOVE" in `db/migrations/0022_identity_public_handle.sql` | applied migration | Applied migrations are never edited (checksum/history integrity) | none at runtime | Keep; the ADR 0021 text now says "WASLA Move Pro (formerly Ceezr)". |
| `$comment` mentioning ceezr in `tests/fixtures/wasla-code.vectors.json` | test fixture | A byte copy of Move Pro's published vectors; the test asserts only `$comment` differs | none at runtime | Keep until Move Pro renames its own fixture comment. |
| `noor-seez/ceezr`, `skyosv10-art/wasla`, `uxxxug/ceezr` | dated ROADMAP history entries and ADR 0022 context | Historical record; the entries before 2026-12-12 describe what was true then | none | Kept as history; current-facing lines are marked "former name". |
| Product key `move` in money/fulfillment producers | `src/modules/fulfillment`, `src/modules/money` | Data key in stored events | migration of stored events | Keep. |
| `uxxxug/wasla-core`, `uxxxug/wasla-market`, `uxxxug/wasla-trust`, `uxxxug/wasla-tools`, `uxxxug/wasla-move-pro` | Repository slugs before the transfer to `waslah-app` (GitHub redirects them). Dated ROADMAP/ADR entries, test fixtures (`tests/contract-registry.test.ts`, `tools/doc-gate/*.test.mjs`), the display label `tools/doc-gate/policy.json` `repository`, and the `Canonical policy` comment in verifier sources | History describes what was true then; fixtures assert parser behaviour, not a live repository; the verifier label changes only with a verifier upgrade (two-step, `WORKFLOW_PINS.json` `verifier`) | none at runtime | **Operational references are renamed (audit F-07, 2026-12-15):** `ci.yml` checkouts of Market, Trust and Tools and the `contract-registry.yml` consumer clones now name `waslah-app/*`; the gate-workflow comment follows in the step-2 PR. A re-created old slug would otherwise be checked out silently. Cross-repository matrix: audit file `12-legacy-repo-reference-matrix.csv`. |
| Former repository paths `uxxxug/wasla-core`, `uxxxug/wasla-market`, `uxxxug/wasla-move-pro`, `uxxxug/wasla-trust`, `uxxxug/wasla-tools` | dated evidence: run links in `docs/foreign-key-parity.md` and `docs/test-partition.md`, API paths in `docs/hosting-readiness.md` (measured 2026-12), `docs/governance/DEPENDENCY_ALERTS_REGISTER.md`, ADR 0022/0023 context, ROADMAP history | Each one records where a measurement was taken at the time; GitHub redirects the old path to `waslah-app/<repo>` | none (links still resolve) | Kept as history. Current-facing text (README, ADR 0028 table, `docs/data-ownership.md`, code comments) uses `waslah-app/<repo>` since 2026-12-16. `ECOSYSTEM_OWNERSHIP.md` is updated by PR #138. The policy.json label and the workflow clone URLs are covered by the row above (F-07, PR #144 merged). |
| `uxxxug/waslah-move` | README, ADR 0028, `ECOSYSTEM_OWNERSHIP.md` | This archive was not transferred: it still lives under `uxxxug` (`GET /repos/uxxxug/waslah-move`, 2026-12-16) | — | Keep: it is the current path. |

Secret scan (2026-12-12): the full history of all branches was scanned for
private keys, live/test payment keys, GitHub/Slack/Google/AWS tokens, Telegram
bot tokens and credentialed database URLs on public hosts. No real secret was
found; the only matches are obviously fake test fixtures (e.g. a dummy Telegram
token in `tests/relay-workers.test.ts`). No value is reproduced here.
