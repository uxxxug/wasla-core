# Architecture Decision Records

ADRs 0001–0020 were accepted before implementation started; 0021 onward were
added with the change they govern, and their text is kept in this directory
because this repository originated them. They are binding
constraints, not suggestions. This file records how each one is enforced in
this repository — the ADR text itself is maintained as the project's decision
record and is not restated here.

| ADR | Decision | Enforcement in this repository | State |
|---|---|---|---|
| 0001 | Three permanently independent repositories | No shared runtime package; contracts are published as files, not imported code | enforced |
| 0002 | CORE ownership boundary | `scripts/check-governance.mjs` rejects MOVE/MARKET tables; `tests/governance.test.ts` rejects their entities in code | enforced |
| 0003 | CORE is the source of truth for identity — **amended by ADR 0027**: each product owns its accounts and sessions; CORE owns the cross-product identity and the links | `src/modules/identity-access` + `db/migrations/0001`, applied and rolled back on PostgreSQL 17.6/18.x | implemented; amended |
| 0004 | Organization = Tenant, flat | `src/modules/organization` — no hierarchy column | implemented |
| 0005 | Money owned entirely by CORE — **superseded in part by ADR 0029**: CORE owns the engine and storage; each product owns its book | Wallet, authorization and balanced append-only ledger module plus migration 0002, applied on real engines; 0009 and 0011 verified as *refusing* rollback while money history would be falsified | implemented |
| 0006 | Commercial Order / Fulfillment / Operational Job separation | Fulfillment stores opaque order/job references and communicates by versioned events | implemented on local bus |
| 0007 | No direct MOVE ↔ MARKET business communication | Governance gate; no MOVE/MARKET client exists in CORE | enforced |
| 0008 | Closed list of synchronous paths | `/v1/access/check`, `/v1/sessions/current`, and since ADR 0033 `POST /v1/tools/access/check` (tool plane only) | enforced |
| 0009 | Event backbone with outbox/inbox | `src/platform/eventing/*`, 12 passing tests | implemented |
| 0010 | CORE degradation rules | not implemented; what exists is fail-closed behaviour (canonical errors, backoff, leases, reclaim budgets, dead letters, `/ready`) rather than a degradation policy, and the ADR text is not in this repository | blocked — B-35 |
| 0011 | Database ownership | `db/migrations/0001` contains CORE tables only; identifier types are recorded in `docs/identifiers.md` and asserted by `src/platform/ids.ts` | enforced |
| 0012 | Pricing / regulatory | not implemented — regulatory policy is an open blocker | blocked |
| 0013 | Subscription / entitlement in CORE | implemented | migration 0010, `src/modules/subscription/`, `docs/subscriptions.md`; policy gaps recorded as B-14…B-19 |
| 0014 | Party profile folded onto Identity | `identity.display_name` only; no separate profile table | implemented |
| 0015 | Reputation in CORE, review content in MARKET | migration 0018, `src/modules/reputation/`, `docs/reputation.md`; signals in CORE, no review text in any column or contract field | implemented; ingestion has no producer yet, and weighting/decay/thresholds/cross-tenant aggregation are open blockers B-31…B-34 |
| 0016 | Channel architecture, Telegram is a channel | `channel_type` on identity links and sessions; Telegram is never the identity | implemented |
| 0017 | CORE internal modularity | Module-boundary test rejects internal cross-imports | enforced |
| 0018 | God-service prevention | Governance gate + no proxy endpoints | enforced |
| 0019 | Deployment independence | Own CI, own manifests, no shared build | implemented |
| 0020 | Pre-implementation gate | Passed for foundation scope only | partial |
| 0021 | Identity public handle (Wasla ID) | `db/migrations/0022`, `src/modules/identity-access/public-handle.ts`, shared vectors `tests/fixtures/wasla-code.vectors.json`, `tests/identity-public-handle.test.ts`; text in `docs/adr/0021-identity-public-handle.md` | schema and domain only (Phase 0) — no route, no event, no producer |
| 0022 | Integration through CORE; repositories stay separate; network owned by CORE, stewarded by MOVE — **§2 superseded by ADR 0028**: the trust network belongs to WASLA Trust | `docs/data-ownership.md` (owned and stewarded lists); no code until a switch-point ADR | accepted, documentation only |
| 0023 | Documentation in the same change is a merge gate | `tools/doc-gate/` engine + `policy.json`, `.github/workflows/doc-gate.yml` (`pull_request_target`, base-branch engine), required status `doc-gate`; policy `docs/governance/DOCUMENTATION_RULE.md`; text in `docs/adr/0023-documentation-in-the-same-change.md` | enforced in CI; ruleset activation recorded in `DOCUMENTATION_RULE.md §٧` |
| 0024 | Identity link return event `core.identity.linked` v1 (owner decision D-2 = A) | `contracts/events/core.identity.linked.v1.schema.json`, `IdentityService.consumeIdentityLinked` (one transaction, outbox last), `tests/identity-link-return.test.ts`; text in `docs/adr/0024-identity-link-return-event.md` | implemented in CORE; MOVE consumer and round-trip proof tracked as O-8 |
| 0025 | Tool registry contract in CORE; the tool plane and its runners run outside it | `contracts/tools/tool-manifest.v1.schema.json`, `contracts/tools/tool-record.v1.schema.json`, `tests/tool-registry-contract.test.ts`, `docs/tool-registry-contract.md`; text in `docs/adr/0025-tool-plane-outside-core.md` | contract published; no registry service, runner, migration or event producer |
| 0028 | Domain Ownership Matrix for the five repositories (Market vs Move Pro boundary; trust network → Trust) | text in `docs/adr/0028-domain-ownership-matrix.md`; `docs/data-ownership.md`, `ECOSYSTEM_OWNERSHIP.md` point to it | accepted |
| 0029 | One ledger engine, separated books per product (`market`/`move_pro`/`trust`), one payment layer (Tap + Moyasar) | text in `docs/adr/0029-finance-books-and-payment-layer.md`; implementation tracked in `docs/EXECUTION_STATE_2026-12.md` | accepted; being implemented |
| 0030 | Contract versioning and compatibility policy | text in `docs/adr/0030-contract-versioning-policy.md`; compat test lands with the first additive upgrade | accepted |
| 0031 | Account-link review cases: a refused merge becomes a case with an owner, a decision and a bounded appeal — never an automatic merge or unlink | `db/migrations/0027_account_link_review.sql`, `src/modules/identity-access/account-link-review.ts`, `account-link-review-http.ts`, `tests/account-link-review.test.ts`; text in `docs/adr/0031-account-link-review-cases.md` | implemented in CORE |
| 0027 | Each product owns its identities; CORE is the link layer (owner decision 2026-12-12) | `db/migrations/0026_account_link.sql`, `src/modules/identity-access/account-links.ts`, `account-links-http.ts`, `tests/account-links.test.ts`; text in `docs/adr/0027-per-product-identity-and-account-links.md` | implemented in CORE; product callers planned |
| 0032 | Bilingual reference geography (`name_en`), drift-refusing imports (create + fill, never overwrite), persisted provenance (`geography_import`, sha256), city codes / append-only legacy codes / coordinate source, districts; core-v1 unchanged | `db/migrations/0029_geography_bilingual_provenance.sql`, `src/modules/geography/dataset.ts`, `service.ts`, `v1.ts`, `address.ts`, `tests/geography-import.test.ts`; text in `docs/adr/0032-geography-bilingual-names-and-import-provenance.md`; contract exposure is the owner decision in `docs/geography-contract-decision.md` | implemented in CORE; no licensed city/district data yet |
| 0033 | Tool permissions (`tools.execute`, `tools.approve`) decided by CORE through one additive path `POST /v1/tools/access/check`; granted to `platform_admin` only | `src/modules/identity-access/domain.ts` (`ToolPermission`, `ROLE_TOOL_PERMISSIONS`), `service.ts` (`hasToolPermission`), `http.ts`, `tests/tools-permissions.test.ts`; text in `docs/adr/0033-tool-permissions-checked-by-core.md` | implemented in CORE; tool-plane caller planned |
| 0034 | Governorate tier between region and city (`governorate`, nullable `city.governorate_id`), district reference points (all-or-none, sourced); same create/fill/drift import rules; core-v1 unchanged | `db/migrations/0031_geography_governorate_tier.sql`, `src/modules/geography/dataset.ts`, `service.ts`, `tests/geography-import.test.ts`; text in `docs/adr/0034-geography-governorate-tier-and-district-points.md` | implemented in CORE; no licensed governorate data yet (source is an owner decision) |
| 0035 | Erasing the contact basis CORE keeps for a product account: raw values become `erased:<id>` markers, rows stay, a shared basis waits for its last product | `db/migrations/0034_account_link_basis_erasure.sql`, `POST /v1/account-links/erase` in `src/modules/identity-access/account-links.ts`, `tests/account-link-erasure.test.ts`; text in `docs/adr/0035-account-link-basis-erasure.md` | proposed; engineering only, no product calls it yet |
| 0036 | RLS contexts are database roles (`wasla_core_auth` read-only for `authenticate`, `wasla_core_relay`), not settings; batch 2 = `session` (app SELECT of own rows only; writes and cross-principal reads through `issue_session`/`revoke_session`, SECURITY DEFINER, owned by NOLOGIN `wasla_core_session_writer`, actor proven by the caller's bearer token); `membership` waits for B-42; `trust_relationship` later | text in `docs/adr/0036-rls-database-contexts.md`; no code yet | proposed (round 10: accepted only on approval of #174); code in later PRs |

Any new synchronous path between systems, or any change to an ownership
boundary, requires a new ADR before the code is written.
