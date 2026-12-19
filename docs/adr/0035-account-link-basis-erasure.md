# ADR 0035 — Erasing the contact basis CORE keeps for a product account

**Status:** proposed — engineering only. The owner's priority after Trust #94 (2026-12-16): "the contact data that stays in Core after erasure". Production activation, and any retention period or automatic deletion, need a separate owner approval
**Date:** 2026-12-16
**Deciders:** identity-access
**Touches:** ADR 0027 (account links), ADR 0031 (review cases), ADR 0028 (domain ownership), migration 0034, `POST /v1/account-links/erase`


> **Note (2026-12-19, owner decision §6.2, ADR 0037).** MOVE's legacy erase path
> (`POST /v1/legacy-identities/erase`, the "MOVE path" below) and the `legacy_id`
> retention reason are removed. A channel is now retained only while another
> product's active link rests on it. `POST /v1/account-links/erase` is unchanged
> otherwise.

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

7. **Partial is said, and is not forever** (review on #153, 2026-12-16):
   - The answer carries `erasure_complete`, `erased_identity_links` and
     `retained_identity_links`. Each retained entry has `identity_link_id`,
     `channel_type` and a `reason`: `active_link:<system>` or `legacy_id`.
     It never carries a value.
   - A retained channel link is marked `identity_link.erasure_requested_at`
     (migration 0034), set once. This marking is how the link is found again:
     after the first erasure the account's own rows no longer hold the raw value.
   - Every later erasure of the account re-checks the marked links of the
     identities its rows point at (the link's `identity_id`, and the case's
     `existing_identity_id` and `claimed_identity_id`). It erases each link once
     nothing holds it, under the same channel locks.
   - The order of checks is: an active link on the basis, then an active link
     of the identity in any product, then `legacy_id`.
8. **The re-read is in the transaction, and gives up loudly.** A review case
   that keeps moving is re-read with the erasing transaction's scope
   (`getReviewCase(id, scope)`). After `LINK_MAX_ATTEMPTS`, the call answers a
   retryable `503 unavailable`, and the whole transaction rolls back.

## `legacy_id` and the raw channel

`legacy_id` is the identifier MOVE resolves the identity by. It is MOVE's
key, not a contact, and `POST /v1/account-links/erase` never touches it: a
product may not erase another product's data. It is a reason to keep a channel
link only while MOVE depends on it. CORE does not record which of an
identity's channels MOVE linked (`identity_link` has no source column), so
while the key is held it keeps every channel of a legacy identity and reports
`legacy_id` for each.

### MOVE's independent erase path (review on #153)

`POST /v1/legacy-identities/erase { legacy_id, reason }` ends that dependency.
It is MOVE's call only: the credential must be a `wasla-move` service
credential (`403` otherwise, `401` anonymous). In one transaction, under the
lock `legacy:wasla-move:<key>` and then the sorted `channel:` locks:

1. `identity.legacy_id` becomes `erased:<identity_id>`. The audit entry
   `identity.legacy_released` carries the identity id and reason, never the
   key. A held `erased:` marker is not a held key: `legacyHeld()` ignores it,
   and a later `move.identity.linked` for that channel adopts a new key
   instead of answering `409` (the person returned to MOVE as a new user).
2. Every raw channel link of the identity that no product still actively
   links is erased like any other (`identity_link.erased`, `via: legacy`).
   A channel another product actively links is kept, marked, and listed in
   `retained_identity_links` with `active_link:<system>`.
3. The answer is `{ legacy_released, erasure_complete, erased_identity_links,
   retained_identity_links }`: no key, no value. A repeat or an unknown key
   answers `200` with `legacy_released: false`, `erasure_complete: true`, and
   writes nothing, so the call does not reveal whether CORE knew the key.

### Unlink re-checks (review on #153)

`POST /v1/account-links/unlink` now runs in one transaction under the account
lock, re-reads the active link under that scope, and then re-checks the marked
(`erasure_requested_at`) channel links of that identity under the sorted
channel locks (`via: release`). So a channel retained only because of the
unlinked product is erased at the unlink itself; the raw value does not wait
for a later erasure call. The product's own unlinked history row still holds
its basis until that product erases the account.

Lock order everywhere is the sorted order `lockAccountLinkKeys` gives in one
call: `account:` < `channel:` < `legacy:`. No path locks a key that sorts before
one it already holds, so the orders cannot cross. Review on #153 (adc5064): the
legacy erasure took `legacy:` alone and then `channel:` in a second call, the
reverse of `registerIdentity`'s single `[channel:C, legacy:L]` call (#152); two
such calls on one person deadlocked (`40P01` → 500; a hang on memory). It now
reads the identity's channels without a lock, locks `[legacy, ...channels]` in
one sorted call, reads them again under the lock, and starts over if a channel
appeared in between (after `LINK_MAX_ATTEMPTS`, `503 unavailable`, nothing
written). Driven by `tests/account-link-lock-order.test.ts` (it timed out on
`adc5064`) and the racing tests in `tests/account-link-erasure.test.ts`.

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
- MOVE Pro adopting `POST /v1/legacy-identities/erase`. Until it does, a
  legacy identity's channels stay marked and retained, and reported as such.
- A Move replay: a `move.identity.linked` event re-delivered after the release
  re-creates the channel link with a new key. CORE cannot tell a replay from a
  return; MOVE must not replay events for a person it erased.
- Recording which channel MOVE linked, so that `legacy_id` holds only that one.
- Payloads CORE stored from other systems (for example Move's
  `core.identity.linked` in `inbound_event`, which carries Telegram ids). These
  are governed by the events ADRs and are not touched here.
- Free-text fields (`reason`, `decision_reason`) may contain what a person
  wrote. They are not rewritten.
- The retention of the marked rows. A final retention period or automatic
  deletion is an owner decision and is not set here.
- Product adoption. No product calls the routes on its main yet. Trust
  (branch `feat/core-erasure-party`) and Move Pro are registered as `planned`
  parties in `contracts/registry.json`, and are re-marked `implemented` with
  evidence once their change is on their main with a Core pin that includes
  the routes.

## Consequences

- Two new authenticated write routes, additive to v1 (ADR 0030).
- Move Pro vendors `core-v1.yaml`. A time-boxed vendored waiver covers the
  window until it re-vendors after this merges.
