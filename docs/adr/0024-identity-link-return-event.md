# ADR 0024 — The identity link answers back: `core.identity.linked` v1

- **Status:** accepted (owner decision D-2 = option A, approved 2026-12-06)
- **Date:** 2026-12-06
- **Touches:** ADR 0003 (CORE is the source of truth for identity), ADR 0009
  (canonical envelope, outbox), ADR 0021 (Wasla ID), ADR 0022 (integration
  through CORE), Move Pro (formerly Ceezr) ADR 0339 stage I1, Move Pro ADR-W09 (call site).
  Register rows: D-2 (decided), O-8, O-19.


> **Superseded (2026-12-19, owner decision §6.2, ADR 0037).** `move.identity.linked`
> and `core.identity.linked` are removed from CORE: no consumer, no producer, no
> schema in `contracts/events/`. The text below is kept as the record of what was
> decided on 2026-12-06.

## Context

`move.identity.linked` v1 (MOVE → CORE) carries a person MOVE already knows and
the Wasla ID MOVE issued to them. CORE consumes it in
`IdentityService.consumeIdentityLinked` (subscription `core.identity.move-link`):
the identity is resolved or created by `(channel_type, external_id)`, MOVE's
`legacy_id` is adopted once, and the code is recorded unchanged or refused with
`409` — never merged (policy B-2).

Nothing told MOVE which CORE identity it had become. `wasla_identities.core_identity_id`
was never filled in any environment. The owner was asked (D-2) how MOVE should
learn it: (A) an asynchronous return event from CORE, (B) a synchronous read of
CORE by MOVE, (C) MOVE computing nothing and waiting for a later migration. The
owner chose **(A)** on 2026-12-06, with the name `core.identity.linked`
accepted provisionally subject to CORE's naming rules.

Before this ADR the consumer also wrote its effects in up to three separate
transactions (person, legacy key, handle). A failure between them left a
partly applied link that at-least-once delivery would then re-enter.

## Decision

1. **Name.** `core.identity.linked`, version `1`, schema
   `contracts/events/core.identity.linked.v1.schema.json`. It complies with the
   catalog's rules: `<producer>.<entity>.<past participle>` like
   `core.identity.verified`; version carried separately in the envelope and the
   file name (ADR 0009, compatibility rules in `docs/event-catalog.md`); it
   matches the doc-gate contract pattern
   `^contracts/events/[a-z]+\.[a-z_]+\.[a-z_]+\.v\d+\.schema\.json$`; and it is
   the very example used in `tools/doc-gate/policy.json`. No other name is
   proposed.
2. **Owner and consumer.** Owner CORE (`identity-access`). Consumer MOVE, which
   sets `wasla_identities.core_identity_id` from `identity_id`. Envelope:
   `producer: wasla-core`, `entity_type: identity`, `entity_id` = the CORE
   `identity_id`, `causation_id` = the inbound `move.identity.linked`
   `event_id`, `correlation_id` carried unchanged.
3. **Payload** (all required, `additionalProperties: false`): `identity_id`,
   `legacy_id` (echoed MOVE key), `channel_type`, `external_id`, `wasla_code`
   (string or null — the code CORE holds after the commit), `identity_created`
   (informational), `linked_at` (CORE's commit clock).
4. **Atomicity.** `consumeIdentityLinked` now decides every refusal first and
   then writes the person, principal and channel link (if new), the
   `core.identity.verified` event (if new), the adopted `legacy_id` (if CORE had
   none), the Wasla ID (if not yet recorded), their audit entries and the
   `core.identity.linked` outbox row in **one** `withTransaction`. The outbox
   append is last in the unit of work, so the answer exists if and only if the
   link committed. If the append fails, nothing of the link remains, and the
   inbound retry applies it whole.
5. **Refusals publish nothing.** Malformed code (`400 invalid_request`); code
   owned by another identity, person already carrying a different code, channel
   already linked to a different MOVE `legacy_id`, `legacy_id` already carried by
   another identity (all `409 conflict`). The third refusal is new: before this
   ADR the link was accepted silently and the first `legacy_id` kept, which was
   harmless while CORE answered nothing, but answering it would tell MOVE that two
   of its users are one CORE person — the silent merge B-2 forbids.
6. **Re-delivery and re-emission (the decision asked for).**
   - Same inbound `event_id`: absorbed by CORE's inbox (`consumer, event_id`);
     the handler does not run and **nothing is re-emitted**. The first answer is
     already in the outbox and is retried by outbound delivery until it lands or
     dead-letters.
   - New inbound `event_id` for a link that already exists (MOVE's
     reconciliation, or MOVE re-enqueuing after it lost the answer): nothing is
     written, no audit is recorded, no second `core.identity.verified` — but
     **`core.identity.linked` is emitted again** with the same `identity_id`.
     This is what makes MOVE's reconciliation job converge without a
     synchronous read of CORE (which option A excludes), and it is safe because
     the consumer treats `legacy_id → identity_id` as set-once.
7. **Concurrency.** Reads happen before the transaction; a concurrent delivery
   can win a unique key in between (`identity_legacy_idx` — on PostgreSQL the
   identity row is inserted first —, the channel key,
   `principal_identity_id_key`, both handle keys). The loser's transaction rolls
   back whole and the link is re-attempted (at most 3 attempts); the re-read sees
   the winner and either resolves to it or refuses with `409`. Measured: three
   concurrent deliveries produce one person, one link, one handle and three
   answers carrying the same `identity_id`, exactly one with
   `identity_created: true`, on both backends.
8. **Delivery, retry and failure.** Standard outbound delivery
   (`docs/outbound-delivery.md`): at-least-once, signed (`x-wasla-signature`),
   to MOVE's registered `event_subscription` for `core.identity.linked`; 5xx,
   408, 429 or no answer retried with backoff; any other 4xx dead-letters the
   delivery, revivable with `npm run revive`. MOVE's intake must therefore
   answer 2xx for an event it records as ignored (duplicate, mismatch,
   unknown user) and reserve non-2xx for "try again later".
9. **Consumer obligations (MOVE).** Idempotent on `event_id`; set-once on
   `core_identity_id`; same value → no-op; different value → refused and
   recorded, never overwritten; `wasla_code` mismatch → refused; unknown or
   erased MOVE user → recorded as ignored; never merges legacy identities.
   Out-of-order safety follows from set-once: no ordering between two answers
   for one `legacy_id` can change the stored value.

## Amendment 1 (2026-12-06) — what a lost race may report

Item 7 above described the retry loop as if a bounded count decided the
outcome. It does not, and the PostgreSQL suite proved it: three deliveries of
one new link could each lose a key to one another, retry instantly, collide
again while the winner was still uncommitted, and on the last attempt the
service converted the *key it happened to lose* into a semantic refusal —
`409 wasla_code already belongs to another identity` for a code that belonged to
the person the same link had just created. Reproduced locally on PostgreSQL 17:
1 rejection in 12 rounds before the change.

A second, quieter race produced the same false conflict without any unique key.
The checks read on separate pooled connections: a delivery that saw no channel
link looked up `wasla_code` on another connection and found it owned by the
twin's identity. Judged against the stale read that looks like a merge attempt;
judged against the world it is one link arriving twice.

The rule this ADR now states:

1. **A refusal must be observed, not inferred.** A unique key proves that a row
   exists, never whose row it is. Exhausting the retries therefore reads the
   committed channel link and applies the payload over it: an identical link
   resolves (`identity_created: false`) and answers again; a row that really
   disagrees still refuses with `409` from the same checks that decide the
   happy path.
2. **A conflict seen across two reads is re-read before it is believed.** When a
   delivery that created the person finds the code owned by another identity, it
   re-reads its own channel: if that channel now points at the code's owner, the
   delivery lost a race to its twin and retries instead of refusing.
3. **Waits are part of the protocol.** Attempts are separated by 2/5/10/20/40 ms
   so a winner can commit without holding a connection, and the bound rose from
   3 to 6. Neither weakens the test: nothing is retried that is not a race.
4. **Exhaustion with nothing committed is reported as it is** — the last database
   error, not a fabricated `409`. A conflict invented to explain a slow commit is
   a wrong answer to MOVE, and MOVE would escalate it as an owner case.

Measured after the change: `tests/identity-link-return.test.ts` green 12
consecutive runs on PostgreSQL 17 (24 cases), including five concurrent
deliveries carrying five different `event_id`s (one person, one link, one
handle, five answers, exactly one creation) and a genuine foreign-code conflict
that still refuses all three concurrent deliveries with `409` and publishes
nothing.

## Consequences

- MOVE can fill `core_identity_id`; the identity bridge is closed in both
  directions at the contract level. Proven end-to-end only when the round trip
  is measured with both services and PostgreSQL (P-1.7 item 3).
- A channel linked to one MOVE user and then sent for another is now a 409
  rather than a silent first-wins. MOVE must treat it as an owner/operator case.
- `legacy_id` is one slot per identity: when another system holds it, CORE links
  by channel only and still answers; MOVE's key is not recorded in CORE then.
- ADR 0008's closed list of synchronous paths is unchanged: no new route.

## Rollback

Unsubscribe MOVE from `core.identity.linked` (event subscriptions are data, not
code). The consumer's atomicity change stands on its own and is not rolled back.
