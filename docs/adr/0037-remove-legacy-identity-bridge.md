# ADR 0037 — The legacy-identity bridge is removed

**Status:** accepted (owner decision §6.2, 2026-12-19)
**Date:** 2026-12-19
**Deciders:** owner · identity-access
**Supersedes:** ADR 0024 (`core.identity.linked` v1); the MOVE legacy erase path of ADR 0035 (`POST /v1/legacy-identities/erase`)
**Touches:** ADR 0027 (account links — see its note of 2026-12-19), ADR 0030 (legacy identifiers), migration 0037

## Context

Before this decision CORE carried a bridge to a legacy identity: MOVE's own
user key on `identity.legacy_id`, with `identity.source_system` naming the
system the key belonged to. It was written by the inbound `move.identity.linked`
event (stage I1 of Move Pro ADR 0339, answered by `core.identity.linked`, ADR
0024), accepted on `POST /v1/identities`, looked up through
`identity_legacy_idx`, used as a reason to keep a channel from erasure, and used
by MOVE to erase a person by that key (`POST /v1/legacy-identities/erase`, ADR
0035).

The owner decided (§6.2) that WASLA starts with a **new independent identity**:
legacy identity sources, legacy linking, `legacy_id`, and `source_system` where
it bridges a legacy identity are removed; there is no hidden compatibility layer
and no automatic linking between products; historical audit records are kept and
real data is never destructively deleted.

## Decision

1. **Removed from the code and the contracts:** `move.identity.linked` (consumer,
   normaliser, schema), `core.identity.linked` (producer, schema), the
   `source_system`/`legacy_id` request fields of `POST /v1/identities` (an
   undeclared body field is now refused with `400`, as for any other field),
   `source_system`/`legacy_id` on `IdentitySummary`, `POST
   /v1/legacy-identities/erase` and `LegacyIdentityErasure`, the `legacy_id`
   retention reason of `POST /v1/account-links/erase`, the `legacy:` lock key,
   `findIdentityByLegacyId` on the identity port, and their tests. No identity
   write path takes a legacy key any more.
2. **The columns stay as history (migration 0037).** `identity.legacy_id` and
   `identity.source_system` are not dropped: rows written before the decision
   hold MOVE keys and the product that created them, and dropping a column is
   irreversible. No code reads them; every identity CORE writes stores the fixed
   values `RETIRED_IDENTITY_COLUMNS` (`'wasla-core'`, `NULL`); an update never
   names them, so a historical value is neither changed nor surfaced. The
   columns carry a `COMMENT` saying so.
3. **`identity_legacy_idx` is dropped (migration 0037).** It existed only so a
   legacy key could be imported once and found again. An index holds no data;
   the rollback recreates it from the same rows.
4. **A legacy key no longer retains a channel from erasure.** Only another
   product's active link does (`active_link:<system>`).

## What is kept, and why

| Kept | Where | Why it is not the legacy-identity bridge |
|---|---|---|
| `organization.source_system`, `organization.legacy_id`, `organization_legacy_idx` | `src/modules/organization`, `src/platform/bootstrap/organization-main.ts` | The idempotency key of `npm run bootstrap:organization` (`source_system = 'bootstrap'`, `legacy_id = <key>`): running the bootstrap twice finds the same organization. It names no person and links nothing across products. |
| `reputation_signal.source_system` | `src/modules/reputation` | The product that produced a rating signal (`market`, …), part of the signal's natural key and frozen by `transition-rules.ts`. Provenance of a fact, not an identity bridge. |
| `producer` on the event envelope | `src/platform/eventing/envelope.ts` | Which product emitted an event. |
| `identity.source_system`, `identity.legacy_id` columns | migration 0001, retired by 0037 | Historical values only; never read; see Decision 2. |

## Consequences

- **Data minimisation follow-up (owner decision, not taken here):** historical
  `identity.legacy_id` values remain in the table. Removing them is a data
  change to real rows and needs the owner's approval and a retention rule.
- **Same-channel resolution is unchanged and is an open owner decision.** See
  the 2026-12-19 note in ADR 0027 and `tests/legacy-identity-removed.test.ts`,
  which pins today's behaviour.
- **Consumers:** Move Pro's `move.identity.linked` producer, its
  `core.identity.linked` consumer and its legacy erase client must be removed in
  Move Pro; Market's core-client must stop reading `source_system`/`legacy_id`
  from `IdentitySummary`. The cross-repository contract-registry check (C1)
  refuses removing a contract that a product still registers as consumed, so
  those product PRs and the consumer pins move first.

## Contract registry: retired, not versioned (2026-12-19)

R-3 says a breaking change ships as `.vN`/`/v2` beside the old version. §6.2
forbids exactly that (a compatibility layer), and an admin override of the
check is forbidden. The registry therefore gains an explicit, reviewed path:
`retired[]` in `contracts/registry.json` (`docs/governance/CONTRACT_REGISTRY.md`
§5, rule R-7). Each removed surface of this ADR is one entry: three whole
contracts, four properties (`legacy_id`/`source_system` on `POST /v1/identities`
and `GET /v1/identities/{identity_id}`) and one enum value (`legacy_id` in the
account-link erasure reasons), each with `decision`, `date`, `pr` and `since`
(`0ba953a1`, the Core commit that still had them).

C1 and X4 accept a removal only when an entry matches it exactly; any other
breaking change fails as before. R1 proves every entry against history, so an
entry cannot pre-authorise a future removal. R2 fails any consumer file that
still references a retired surface, with no waiver; applied
`migrations/*.sql` are excluded as immutable history. Tests:
`tests/contract-registry-retired.test.ts`, including a mutation proof.

## Rollback

`db/migrations/0037_retire_legacy_identity.down.sql` recreates the index and
clears the column comments; it changes no row. Restoring the bridge itself is a
code revert and an owner decision, not a schema rollback.
