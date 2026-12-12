# ADR 0027 — Each product owns its identities; CORE is the link layer between them

**Status:** accepted (owner decision, WASLA master completion directive, 2026-12-12)
**Date:** 2026-12-12
**Deciders:** owner · architecture
**Amends:** ADR 0003 (CORE is the source of truth for identity)
**Touches:** ADR 0016 (Telegram is a channel), ADR 0022 (integration through CORE), ADR 0024 (`core.identity.linked`)

## Context

ADR 0003 made CORE the source of truth for identity. In practice each product
already runs its own accounts: MOVE PRO (Supabase auth, Telegram users and
drivers), MARKET (`WS-` users, its own sessions and roles) and TRUST (its own
users). The owner's decision of 2026-12-12 settles the question:

- MOVE PRO, MARKET and TRUST each keep an **independent identity source**.
- CORE is **not** imposed as a unified identity provider that removes that
  independence.
- A unified **link layer** carries the identifiers and relations the products
  need to share facts, and keeps three things apart: the account inside each
  product, the cross-product link identifier, and sessions and permissions.
- Accounts are never merged by mistake, and never linked because data looks
  similar.

## Decision

1. **The account belongs to the product.** Sign-in, sessions, roles and
   permissions inside a product are that product's. CORE does not issue a
   product's end-user sessions and does not decide what a person may do inside a
   product.
2. **The CORE identity is the link subject.** `identity.identity_id` is the
   cross-product identifier: the one id under which a rating, a trust
   relationship, a ledger entry or a notification recipient can be shared by
   products that each know the person under their own account id.
3. **`account_link` records the link** (migration 0026): `(system, account_id)`
   → `identity_id`, with the basis it rests on (`basis_channel_type`,
   `basis_external_id`, `basis_verified_at`), a status (`active` | `unlinked`)
   and timestamps. `system` is one of `wasla-market`, `wasla-move`,
   `wasla-trust`.
4. **The product is the credential.** The routes (`POST /v1/account-links`,
   `GET /v1/account-links/{account_id}`, `POST /v1/account-links/unlink`)
   require the `service` role, and `system` is the credential's `service_name`.
   There is no `system` field: one product cannot write, read or end another
   product's links.
5. **A link rests only on a product-verified channel identifier**: `telegram`
   (signed initData), `phone` or `email` (an OTP the product verified), sent as
   the exact identifier with the time it was verified. `web` and `partner_api`
   identifiers prove nothing about a person and are refused. Names, numbers that
   look alike, or any other data cannot be a basis because the API has nowhere to
   put them; the identifier is matched exactly, without trimming.
6. **Nothing is merged.** Two partial unique indexes over active links refuse:
   - a product account linked to two identities (`account_link_account_active_key`);
   - one identity linked to two accounts of the same product
     (`account_link_identity_active_key`).
   Either case answers `409` naming the existing link. The only resolution is an
   explicit `unlink` with a reason, then a new link, both audited.
7. **History is kept.** A link moves once, `active → unlinked`; it is never
   rewritten and never deleted (`account_link_transition`,
   `account_link_no_delete`). Every link and unlink writes an audit entry naming
   the service principal, the system and the basis channel type, never the
   identifier itself.
8. **The identity a link creates** is an ordinary CORE identity with
   `source_system` = the product, one channel link (the verified basis) and
   `core.identity.verified`, in the same transaction as the link.

## What changes for ADR 0003

ADR 0003 stays true of what CORE owns: the cross-product identity record, its
channel links and the principals of CORE's own API. It is no longer read as
"products must authenticate their users through CORE". The ADR index records
the amendment.

## Consequences

- The Move Pro integration path through `move.identity.linked` (ADR 0024) stays
  valid and is one way MOVE PRO can create the link subject; the account-link
  API is the synchronous way any product records its own account.
- Producers that need a CORE subject (MARKET's `market.review.rated`, Trust's
  relationships) resolve it with `GET /v1/account-links/{account_id}` instead of
  guessing it from profile data.
- Until a product calls these routes, its consumer parties in
  `contracts/registry.json` stay `planned`.

## Not decided here

- Whether a person may see, in one product, which other products they are linked
  in. That is a product and privacy decision for the owner.
- Self-service unlink by the person. Today only the product's service credential
  can end a link.

## Amendment 1 (2026-12-12) — a link decision is made under locks, on one connection

A measured defect: two identical concurrent links could answer `[201, 409]`
instead of `[200, 201]`, and the loser opened a review case for a conflict that
did not exist. The decision read the channel's owner and the account's active
link as two autocommit statements with two snapshots; a twin committing between
them produced a world that never existed. Decision: `linkAccount` decides inside
one transaction that first takes a transaction-scoped advisory lock on
`account:<system>:<account_id>` and `channel:<channel_type>:<external_id>`
(sorted), and reads on that transaction's connection. Refusals stage nothing and
the review case is opened afterwards, as before. No route, status, event or
schema changes. Evidence, traces and the stability record:
[`docs/governance/ACCOUNT-LINK-CONCURRENCY.md`](../governance/ACCOUNT-LINK-CONCURRENCY.md).
