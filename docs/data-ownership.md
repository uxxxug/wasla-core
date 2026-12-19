# WASLA — Data Ownership

One entity, one source of truth. Other systems may hold an id, an opaque
reference or a projection — never a second source of truth.

> **Current authority: [ADR 0028 — Domain Ownership Matrix](adr/0028-domain-ownership-matrix.md)
> (2026-12-12).** Where this page and ADR 0028 differ, ADR 0028 wins. The owner's
> final decisions moved three things out of CORE's ownership: product accounts
> and sessions (each product's own identity source, ADR 0027), the trust network
> and identity proofing (WASLA Trust), and the money itself (one book per
> product in CORE's engine, ADR 0029). The lists below are corrected accordingly.

## CORE owns

The cross-product identity (link subject), Identity Link, Account link and its
review queue, CORE's own Session/Principal/Role/Permission grant (for CORE's API,
not the products'), Organization, Membership, Geography registry, the ledger
**engine** and payment layer (the money in each book is the product's; tables
`finance_account`, `finance_journal`, `finance_journal_line`, migration 0030 — see
`docs/finance-books.md`; `finance_document`, `finance_provider_event`, migration 0032 — see
`docs/finance-documents.md`),
Reputation signal and the central rating policy, Notification routing, Audit
entry, Outbox, Inbox, Channel, Channel adapter, Integration, Fulfillment,
contracts and the contract registry. The account-link review case — its evidence, assignment, decision, decision reason and appeal — is CORE's record too; a reviewer's decision is a finding, never a link change, so a product reads the case through CORE's API and keeps no parallel review queue of its own.

Membership lifecycle (migration 0036, B-42, 2026-12-19): `membership.version`,
`expires_at` and `revoked_at` are CORE's authoritative record of whether a
membership grants anything *now*. A revoked or expired membership is kept as
history, never deleted, and every session minted against an older version is
refused at its next decision. Products read memberships only through CORE.

Legacy identity (migration 0037, ADR 0037, owner decision §6.2, 2026-12-19):
CORE holds **no** legacy-identity key. `identity.legacy_id` and
`identity.source_system` remain only as historical columns — never read, `NULL`
and `'wasla-core'` on every identity written since — and `identity_legacy_idx`
is dropped. No product's own user key is a cross-reference CORE keeps for an
identity; a product links its account only through `account_link`.

Former CORE claims now owned elsewhere: KYC record, Document, Network
relationship, Endorsement, Circle, Circle membership, Circle consent log, Trust
signal semantics → **WASLA Trust**. Plan/Subscription *decisions* for Move Pro
providers → **WASLA Move Pro** (CORE records billing in the `move_pro` book).
Message, Support case → open owner decision D-4.

## WASLA Move Pro owns (`waslah-app/move-pro`)

Driver, driver profile/capability/eligibility/availability, Vehicle, Fleet,
Operational Job, Ride, Delivery execution, Dispatch, Matching, Offer,
Assignment, Tracking, route/execution state, Proof of Delivery, Safety, SOS,
driver and rider operational surfaces, its own accounts and sessions, transport
and delivery providers, Explore listings (vehicles, equipment, mobility
services, data-driven categories), Explore bookings and availability.

## WASLA Market owns (`waslah-app/market`)

Merchant, Store, store staff, Product, Category, Catalog, Inventory,
Reservation, Commercial Order, Order Item, Search, commercial review content,
marketplace and B2B/partner commerce surfaces, store pricing, its own accounts
and sessions, review moderation and the independent rating-review admin role.

## WASLA Trust owns (`waslah-app/trust`)

Its own accounts and sessions, identity proofing, verification states, trust
levels, the trust network (relationships, endorsements, circles, consent log),
decision log, compliance and access-risk review.

## Stewarded by MOVE until the switch point (ADR 0022; network part superseded by ADR 0028)

The following are CORE's by ownership and live today in MOVE alone, which writes
them as a temporary steward: the Wasla ID (`wasla_identities`, its code
tombstones and QR version), and the network (`network_relationships`,
`network_endorsements`, `circles`, `circle_members`, `circle_consent_log`).
CORE writes no second copy of any of them before an ADR names the switch point
for that entity; after it, the right to write moves once, and MOVE keeps an id
or a projection only. Mobility routines and managed dependents are MOVE's, and
carry a circle id only. **Superseded in part (ADR 0028):** the network entities
move to WASLA Trust, not to CORE; the Wasla ID switch point is unchanged.

## Forbidden

- Cross-database reads of another system's tables.
- Direct foreign keys across system boundaries.
- Shared mutable tables.
- A CORE endpoint returning MOVE- or MARKET-owned data.
- A direct MOVE ↔ MARKET business call.

Enforced by `scripts/check-governance.mjs` and `tests/governance.test.ts`.

## Reputation, where the line actually falls

`Reputation` and `Trust signal` above are CORE's; `commercial review content`
under MARKET is not. The split is enforced by shape, not by convention: the
`reputation_signal` table has no text column beyond a retraction reason, and the
`market.review.rated` contract has no field a review could arrive in — an
inbound payload that invents one is refused rather than trimmed. CORE holds the
rating, the subject, the producer and the producer's opaque reference to the
review; MARKET holds what a person wrote, and is therefore the only system that
can moderate it, redact it or delete it.

A standing is CORE's answer and CORE stores none of it: it is derived from the
signals on every read. See `docs/reputation.md`.

## Cross-references CORE may hold

`order_ref`, `job_ref`, `fulfillment_ref` — opaque strings. CORE stores them to
correlate a fulfillment; it does not interpret or expose their contents.
