# ADR 0026 — Products request notifications through CORE, by template key

**Status:** accepted (owner decision D-NOTIFICATION-CONTRACT, 2026-12-09)
**Date:** 2026-12-09
**Deciders:** owner · architecture
**Related:** D-NOTIFICATION-CONTRACT, ADR 0022 (integration through CORE), `docs/notifications.md`

## Context

CORE owns the notification machinery — recipients, channels, retry, dedupe, the
delivery log — but until now it only notified on `core.*` events it produced
itself (`NotificationRecipientRegistry.register` refuses any other event type).
MARKET therefore had no way to have CORE tell a customer that an order is
confirmed without building a second channel and a second delivery log, which is
exactly what the owner's decision forbids.

The owner decided (D-NOTIFICATION-CONTRACT): CORE owns reception, verification,
routing, preferences, channels, dedupe, retry and the delivery log; each
repository keeps its own events, meaning and specialised content; events travel
through a unified contract and an outbox; the contract carries source identity,
schema version, event id, idempotency key, the recipient's CORE identity, the
entity reference and schema-approved data; CORE verifies the source and recipient
before delivery and does not accept arbitrary sends; a failed notification never
changes the business fact; order/ride/membership logic never moves into CORE.

## Decision

1. A product asks for a message by emitting `<product>.notification.requested`
   (v1) through its transactional outbox and submitting it to `POST /v1/events`.
   The ingress rule already ties the authenticated service to the event prefix,
   so only MARKET may assert `market.*`, and `producer` must equal the caller.
2. The payload names a CORE identity, a channel, a **CORE-owned template key** and
   schema-approved scalar data. It carries no address and no free text: the
   words a person reads are CORE's, so a product cannot put arbitrary content on
   CORE's channel.
3. Eligibility is enforced in this order: known template → verified channel link
   → active preference row (tenant-scoped, else platform-wide) → queue with
   `idempotency_key = <producer>:<request_id>`. A refusal is audited
   (`notification.refused`) and the event is still handled.
4. CORE emits `core.notification.issued` inside the same transaction as the
   queued row. The `notification.event_id` foreign key points at a CORE outbox
   event, so a notification remains a CORE fact with a CORE audit trail.
5. `market.notification.requested` is `market.*` and owned by MARKET; CORE keeps
   the copy of the schema it consumes, like `market.order.created`. The
   "unified contract" is the shared payload shape and its validation, not a
   second event namespace that would let a product write into `core.*`.

## Consequences

- MARKET gains delivery without a channel, a retry loop or a delivery log of its
  own; the delivery log is CORE's `notification` table and `GET /v1/notifications`.
- A product's business event can succeed while its notification is refused; the
  refusal is visible in the audit trail and never rolls the business fact back.
- The template catalogue is now a product-facing surface. Adding a template is a
  CORE code change with a test, not a request field.
- Per-template preferences and production channels are not part of this ADR;
  they remain open and are listed in the final report.

## Alternatives rejected

- **Free-text subject/body from the product.** Gives a product the ability to put
  any content on CORE's channel and makes abuse review impossible.
- **`core.notification.requested` emitted by MARKET.** The ingress rule refuses
  `core.*` from any product; allowing it would let a product forge CORE events.
- **A second delivery path in MARKET.** Duplicates the channel, the retry policy
  and the delivery log, and the owner's decision explicitly forbids it.
