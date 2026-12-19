# ADR 0028 — Domain Ownership Matrix for the five WASLA repositories

**Status:** accepted (owner master execution directive, 2026-12-12)
**Date:** 2026-12-12
**Deciders:** owner · architecture
**Supersedes:** ADR 0022 §2 ("the network is CORE's by ownership, stewarded by MOVE") — the trust network now belongs to WASLA Trust; the "CORE owns money" reading of ADR 0005 (see ADR 0029); the "CORE owns identity" reading of ADR 0003 (already amended by ADR 0027).
**Amends:** ADR 0001 (three repositories → five repositories plus one archive), ADR 0002 (CORE ownership boundary), `docs/data-ownership.md`, `ECOSYSTEM_OWNERSHIP.md`.
**Cross-repository:** WASLA Move Pro ADR 0094 and ADR 0095 deferred CORE integration (owner instruction `O-7` of 2026-09-13 in that repository); Move Pro ADR 0341 resumed it under independent product identity. Under this ADR, the deferral of 0094/0095 is superseded by 0341 + ADR 0027 + this matrix; Move Pro marks them in its own repository (its owner agent does the edit, this ADR records the decision).

## Context

The owner's directive of 2026-12-12 requires a Domain Ownership Matrix before any
restructuring, settles that Move Pro, Market and Trust each keep an independent
identity source (ADR 0027), that Market and Trust money is independent from Move
Pro money (ADR 0029), and that Explore (Move Pro) is an open marketplace for
vehicles and mobility services. The previous ownership lists in this repository
(`docs/data-ownership.md`, `ECOSYSTEM_OWNERSHIP.md`) still said CORE owns
identity, money and the trust network, and named repositories by former names
(`ceezr`, `skyosv10`). This ADR is the single current reference; the other
documents point here.

## Repositories

Repository paths updated 2026-12-16: the five repositories now live under the
`waslah-app` organization (the former `uxxxug/wasla-*` paths redirect). The
archive stays at `uxxxug/waslah-move`. Former names and paths:
[`docs/governance/LEGACY_IDENTIFIERS.md`](../governance/LEGACY_IDENTIFIERS.md).

| Repository | Product | Role |
|---|---|---|
| `waslah-app/core` | WASLA Core | Shared contracts, event backbone, link layer, central engines (ledger, payments, notifications, geography registry, reputation signals, fulfillment coordination). Not an identity source and not the owner of any product's money. |
| `waslah-app/market` | WASLA Market | Marketplace: merchants, stores, catalog, inventory, commercial orders, customers, reviews content. |
| `waslah-app/move-pro` | WASLA Move Pro | Mobility: drivers, vehicles, transport/delivery providers, jobs, rides, bookings, and Explore (open services & vehicles marketplace). |
| `waslah-app/trust` | WASLA Trust | Identity proofing, verification, trust levels, trust network, compliance, access risk. |
| `waslah-app/tools` | WASLA Tools | Tool registry service, execution, isolation (VM runner), evidence, audit, risk control. |
| `uxxxug/waslah-move` | — (archive) | The old Move project. History only, read-only, not a product. |

## The matrix

Columns: owner repository · source of truth · writer service · consumers ·
interface · permission rule · lifecycle owner · data-transfer rule.

| Domain | Owner | Source of truth | Writer | Consumers | Interface | Permissions | Lifecycle | Transfer rule |
|---|---|---|---|---|---|---|---|---|
| Product accounts, sessions, in-product roles | each product (Market, Move Pro, Trust) | the product's own DB | the product's auth service | — | product APIs | the product alone decides | the product | never copied; Core receives `(system, account_id)` only through account links |
| Cross-product link subject + account links | Core | `identity`, `account_link` (+ the review queue of ADR 0031, being built) | Core identity-access | Market, Move Pro, Trust | `POST/GET /v1/account-links*`, `/v1/account-link-reviews*`, `core.identity.*` | product service credential (system = credential); human approver for conflicts | Core (ADR 0027; review queue ADR 0031) | exact verified identifier only; never on name/phone/email similarity |
| Identity proofing (KYC), verification states, trust levels, trust network (relationships, endorsements, circles, consent log) | Trust | Trust DB | Trust services | Market, Move Pro (read-only outcomes) | `trust.verification.changed` v1 (planned) + Trust read API | a verification outcome grants NO permission in another product | Trust | outcomes only, never documents; Core's `src/modules/trust` is legacy, not the owner (no new writes planned) |
| Store/merchant catalog (goods, store services), inventory | Market | Market DB | Market catalog service | Core fulfillment (opaque refs) | Market API | Market roles | Market | ids only |
| Explore catalog: vehicle listings, mobility services, equipment, transport services, their data-driven category/attribute schema | Move Pro | Move Pro DB | Move Pro Explore service | — | Move Pro API | Move Pro roles (lister, customer, admin) | Move Pro | ids only |
| Providers — merchants/stores | Market | Market DB | Market | Core (organization link) | Market API | Market | Market | ids only |
| Providers — drivers, delivery providers, Explore listers (individuals and companies) | Move Pro | Move Pro DB | Move Pro | Core (account link, fulfillment) | Move Pro API | Move Pro | Move Pro | ids only; the same person as a Market merchant is related only through Core account links, never a shared provider record |
| Ads, promotions, offers, coupons | the product where the offer is shown (Market promotions; Move Pro Explore offers and dispatch offers) | that product | that product | Core finance (discount amount only) | product API; Core finance discount line | product | product | Core computes the money effect of a discount the product decided; it never decides who gets one |
| Commercial orders | Market | Market DB | Market orders | Core fulfillment | `market.order.created` v1 | Market | Market | Core holds `order_id` only |
| Mobility orders, jobs, rides, deliveries, dispatch, tracking, POD | Move Pro | Move Pro DB | Move Pro | Core fulfillment | `move.job.*` v1 | Move Pro | Move Pro | Core holds `job_id` only |
| Bookings — store reservations / inventory holds | Market | Market DB | Market | — | Market API | Market | Market | — |
| Bookings — Explore resources (vehicles, equipment, services) incl. overlap prevention | Move Pro | Move Pro DB | Move Pro bookings | — | Move Pro API | Move Pro | Move Pro | — |
| Fulfillment coordination (commercial order ↔ operational job) | Core | `fulfillment` | Core fulfillment | Market, Move Pro | `core.fulfillment.*` v1 | service credentials | Core (ADR 0006) | opaque references |
| Money: ledger engine, accounts, postings, reversals, reconciliation | Core provides the engine; each product OWNS its book | Core `finance_*` tables, partitioned by book | Core finance, on behalf of the book named by the caller's credential | the owning product only | `/v1/finance/*` (ADR 0029) | a product can read/write only its own book | Core engine; policy values by the owning product + owner approval | no posting spans books; inter-book money is two linked postings |
| Payments with providers (Tap, Moyasar) | Core payment layer, per-book merchant configuration | Core `payment_intent` | Core payments | owning product | `/v1/payment-intents*`, `/v1/payments/webhooks/{provider}` | per-book | Core state machine | Move Pro's existing Tap/Moyasar code is transitional and migrates behind a flag |
| Subscriptions/plans for providers (Move Pro: drivers, delivery, Explore listers) | Move Pro decides plans & who may work; Core engine records billing lifecycle in the `move_pro` book | Move Pro (operational entitlement) + Core (billing records) | Move Pro / Core finance | — | `/v1/finance/*` | Move Pro | Move Pro | — |
| Commissions, fees, tax configuration | the owning product's book; tax per country in Core config | Core finance config (non-production values only until owner approval) | Core finance | owning product | `/v1/finance/*` | owner approval to activate | owner | no invented rates |
| Cancellation & refund decision | the product that owns the order/booking | product | product | Core finance/payments | product API → Core refund | product rules | product | Core executes the money effect in the owning book; never decides the cancellation |
| Ratings — review content, moderation, admin review | Market (Move Pro for trip ratings when built) | product DB | product | Core | `market.review.*` v1 | independent admin role in the product | product | Core gets rating + references only |
| Reputation signals + central rating policy (edit window 72h) | Core | `reputation_signal`, policy contract | Core reputation | Market, Move Pro | `GET /v1/policies/reputation`, `core.reputation.*` | — | Core | — |
| Notifications routing, templates, preferences | Core | Core notification | Core | all | `*.notification.requested` v1 | service credentials | Core | products request, Core delivers |
| Geography registry (countries, regions, cities, districts, service areas, currency, timezone) | Core | Core `geo_*` + `contracts/geography/*.json` | Core | all | `GET /v1/geography/*`, vendored registry file | read-only for products | Core | products copy codes byte-for-byte |
| Contracts (events, HTTP, notifications, tools, policies, geography) | Core | `contracts/**`, `contracts/registry.json` | Core | all | files + registry check | change only via Core PR that updates consumers (ADR 0030) | Core | pinned SHA per consumer |
| Tool registry service, runners, isolation VM, evidence | Tools | Tools DB | Tools | — | Tools API; tool manifest contract owned by Core (ADR 0025) | Tools policies | Tools | — |
| Chat / conversation content | open owner decision (D-4) | — | — | — | — | — | — | unchanged |

## Market vs Move Pro — the boundary rule

1. **The resource decides, not the screen.** If the thing sold is the use or
   movement of a vehicle, a driver, equipment or a transport service, it is
   Move Pro's (Explore). If it is goods, or a service a store sells from its
   catalog, it is Market's. A store's own delivery is a Market order that asks
   Core fulfillment for a Move Pro job.
2. **No cross-listing.** Neither product stores the other's catalog, listing,
   provider, order or booking. A screen that shows both reads each from its owner.
3. **One person, two roles.** A merchant who is also a driver has two accounts in
   two products, related by Core account links only after exact verification.
4. **Money follows the owner.** Market's revenue, commissions and refunds are in
   the `market` book; Move Pro's subscriptions, commissions and payouts are in
   the `move_pro` book. Delivery done by Move Pro for a Market order is settled by
   an inter-book settlement pair, never by one entry touching both books.
5. **Cancellation and refunds** are decided by the owner of the order/booking and
   executed in the owner's book; a cancellation propagated through Core
   fulfillment never cancels the other product's object directly.

## Consequences

- `docs/data-ownership.md` and `ECOSYSTEM_OWNERSHIP.md` are rewritten to point here.
- Core's `src/modules/trust` and its tables stay (no destructive migration), are
  marked legacy, and get no new writers; the trust network moves to Trust.
- Any future change that would give a second repository write access to a domain
  above needs a new ADR first.
- Readiness of each row is tracked in `docs/EXECUTION_STATE_2026-12.md`; this ADR
  states ownership, not that every interface is built.
