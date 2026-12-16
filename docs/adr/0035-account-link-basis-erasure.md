# ADR 0035 — Erasing the contact basis CORE keeps for a product account

**Status:** proposed — engineering only. The owner's priority after Trust #94 (2026-12-16): "the contact data that stays in Core after erasure". Production activation, and any retention period or automatic deletion, need a separate owner approval
**Date:** 2026-12-16
**Deciders:** identity-access
**Touches:** ADR 0027 (account links), ADR 0031 (review cases), ADR 0028 (domain ownership), migration 0034, `POST /v1/account-links/erase`

## Context

A product verifies a channel, such as a phone number from an OTP, and links its
account to a CORE identity with that channel as the basis (ADR 0027). CORE keeps
the exact identifier it was given, in three places:

| Column | Written by |
|---|---|
| `account_link.basis_external_id` | every link, active or unlinked |
| `account_link_review_case.channel_external_id` | every refused link (ADR 0031) |
| `identity_link.external_id` | the channel of an identity CORE created for a link, or one registered with `POST /v1/identities` |

The audit entries and events name only the channel type. Trust sends the
verified destination itself, a phone number or an email address, as the basis
(`src/verification/core-links.ts` in wasla-trust).

When Trust erases a person (Trust #94), the person's contact value is removed
from Trust and stays in CORE. Unlinking does not change this: the unlinked row
keeps its basis, and the row cannot be deleted (`account_link_no_delete`).

## Decision

1. **One call per product account.** `POST /v1/account-links/erase
   { account_id, reason }`, with the product's own service credential. The
   product comes from the credential, as on every account-link route.
2. **What it does, in one transaction:**
   - ends the account's active link, audited as `account.unlinked` with the
     reason;
   - replaces `basis_external_id` on every link row of that account with
     `erased:<account_link_id>`;
   - replaces `channel_external_id` on every review case of that account with
     `erased:<review_case_id>`;
   - replaces `identity_link.external_id` of that basis with
     `erased:<identity_link_id>`, but only when nothing else still resolves
     people through the identity: no `legacy_id`, and no active link in any
     product.
3. **Kept, not deleted.** Rows, ids, timestamps, channel types and statuses
   stay. The history ("this account was linked to this identity from T1 to
   T2") survives. The value that identifies the person does not.
4. **Shared bases are respected.** If Market still has an active link on the
   same phone, the identity's channel stays until Market erases too. One
   product cannot erase what another product still relies on. Each product
   erases only its own rows.
5. **Idempotent and silent on a repeat.** A repeat, or an account CORE never
   saw, answers `200` with zero counts and writes no audit. The answer does
   not reveal whether CORE knew the account.
6. **The database enforces it** (migration 0034):
   - `account_link_transition`: an unlinked row may only move
     `basis_external_id` to its own marker, and an erased row is final.
   - `account_link_review_transition`: an erasure may change the channel
     identifier and nothing else, before the state table applies.
   - Links refuse a basis that starts with `erased:`, so no link can be made
     to look erased.
7. **No resurrection.** After erasure, the same phone linked again finds no
   channel and creates a new identity. This is the existing rule of ADR 0027,
   not a merge.
8. **Locks.** `account:<system>:<id>` is taken first, then the sorted
   `channel:` keys of the bases being erased: the same keys a link takes.
   The in-memory store holds its lock keys by digest, as PostgreSQL holds
   `hashtextextended(key)`, so no raw value is kept as a key in memory either.
9. **Audit.** `account.unlinked` (via erasure), `account_link.basis_erased`,
   `account_link_review_case.channel_erased`, `identity_link.erased`. Each
   names the row and the channel type, never the value.

## Rejected alternatives

- **Delete the rows.** This breaks `account_link_no_delete`, the review-case
  history and the foreign keys to `identity`. It would also erase the record
  that a link existed, which is not personal data.
- **Hash the value instead of a marker.** A phone number has a small space;
  a hash of it can be reversed by enumeration.
- **Erase the identity's channel regardless.** Market's link on the same phone
  would then rest on nothing, and Move's legacy resolution would break. That
  changes another product's data, which the boundaries forbid.
- **A `409` when a reviewer moves the case during erasure.** Erasure does not
  depend on how the case is being handled, so it re-reads and writes again
  (bounded). No conflict status is published.

## Not covered (open)

- `identity_link` rows registered through `POST /v1/identities` with no
  account link. No product has an erase call for them yet.
- Payloads CORE stored from other systems (for example Move's
  `core.identity.linked` in `inbound_event`, which carries Telegram ids). These
  are governed by the events ADRs and are not touched here.
- Free-text fields (`reason`, `decision_reason`) may contain what a person
  wrote. They are not rewritten.
- The retention of the marked rows. A final retention period or automatic
  deletion is an owner decision and is not set here.
- Product adoption. No product calls the route yet. Each product becomes a
  party in `contracts/registry.json` when it adopts the route with a Core pin
  that includes it. Trust first.

## Consequences

- One new authenticated write route, additive to v1 (ADR 0030).
- Move Pro vendors `core-v1.yaml`. A time-boxed vendored waiver covers the
  window until it re-vendors after this merges.
