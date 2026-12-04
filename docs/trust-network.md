# The trust network in CORE

The trust graph is a CORE module: who a person saved, restricted or blocked, the
circles they belong to, the invitations they sent or answered, the endorsements
they gave, received, accepted or withdrew, and the append-only record of the
consents behind all of it. It is keyed by `identity_id` and reads nothing from
MOVE or MARKET. The cross-database read ADR 0339 forbids never has to happen,
because the graph names identities rather than orders or listings.

This page exists to keep five different claims apart. They are routinely
confused in review, and the confusion is asymmetric: a green test suite is read
as "launched" when it only ever meant the first of them.

## The five stages

| Stage | State now | What would prove it |
| --- | --- | --- |
| 1. Trust module implemented in CORE | Done | `tests/trust.test.ts` (reference store) and `tests/trust-postgres.test.ts` (SQL), both green; typecheck green |
| 2. Schema and migrations ready | Done | `db/migrations/0023_trust_network.sql` applies forward and rolls back; column, check, key and delete-path parity suites pass against a live database |
| 3. MOVE ↔ CORE integration ready | Not started | A versioned CORE route MOVE actually calls, and an agreement on which system owns each write. Neither exists |
| 4. Live data migration / source of truth | Not started, and not implied by 1–3 | A migration of any real graph from MOVE into CORE, with a reconciled count, a rollback plan and a window in which both systems are read |
| 5. Operational readiness and launch | Not started | Rollout plan, monitoring, on-call ownership, rate limits sized for real traffic, and the product decision that the graph is live |

**Stage 1 is not stage 4.** The module stores and enforces the graph; it does not
move anyone's existing data, and the entry point of the module is not a data
migration. Nothing in this pull request reads or writes MOVE, deploys CORE to
MOVE's host, or switches any live product onto this graph. Migration 0023 creates
five empty tables. An empty table is a shape, not a history.

## Who may be named on a card

`IdentityTrustDirectory` is the single place that decides whether an identity can
appear in the graph at all. It answers nothing — the same absence a code nobody
holds produces — in three cases:

1. **The identity is not `active`.** `suspended` and `merged` identities are
   absent, and an erased person's printed code stops resolving rather than
   pointing at a survivor.
2. **The identity has no public handle.** A card needs a code to name; a person
   who has not been issued one cannot be invited, saved or endorsed yet.
3. **The identity is not a person.** An identity whose principal carries a
   `service_name` is a system acting on CORE. Naming it on a card would offer a
   caller the chance to save, invite, endorse or block a service.

### Staff accounts, and why there is no staff rule here

CORE has no staff or employee flag. `platform_admin`, `org_admin`, `org_member`,
`support_agent` and `service` are roles in a membership, which is a property of a
principal acting inside an organisation — not a property of an identity. An
administrator is still a person, and their card is governed by the same rules as
everyone else's: a block is a block, a circle is a circle, and an endorsement
needs two consents.

Hiding "staff" would therefore require a field in the identity contract. A local
list of roles inside the trust module would be a second source of truth for who
exists, and the two lists would drift the first time a role was added. The
absence is recorded here so that a reviewer reads it as a decision rather than an
oversight; if a staff flag is ever added to identities, it belongs in the identity
module and this directory reads it — one line, one policy, both backends.

## One answer for every invisible case

A code that names a blocked person, an unheld code, a malformed code and an
invisible identity all produce the same body: `found: false` on a card, and
`{ found: false }` from a command. There is no `403`, and no `404` on
`GET /v1/trust/circles/{circle_id}` either — a distinct status is an oracle that
confirms the thing exists. `tests/trust.test.ts` asserts the body rather than the
reason, and reads the contract to keep the documented statuses honest.

## Limits and races

Three limits exist: twenty circles per owner, fifty seats per circle and twenty
invitations per sender per day. Each is a read followed by a write, so each is
enforced inside the transaction that writes:

- Every command takes `TrustRepository.lock(scope, keys)` on the identities and
  circles it names. Keys are acquired in sorted order, so two commands naming the
  same pair take their locks in the same order and cannot deadlock.
- Postgres implements the lock with `pg_advisory_xact_lock(hashtextextended(key,
  0))`, released by commit or rollback.
- The reference store implements it with a queue per key, released by the
  journal's settle hook — the same lifetime, so the two backends fail the same
  race the same way.
- The counts and the block-sensitivity checks then run on the transaction's own
  connection (`runner(pool, scope)`), not on the pool, so they see exactly what
  the write sees.

A block is the strongest of these: it removes both parties from every shared
circle, including a third party's circle and a pending invitation, and deletes
both endorsements in the same commit.

Every command that names a person re-reads the reverse direction under the pair's
locks, because the code was resolved visible before the transaction opened and a
block may have landed since. An invitation, an acceptance, an endorsement and a
plain `relationship.set` all answer `found:false` when a block beat them, and
none of them leaves a row behind. A `saved` or `restricted` written after a block
would be a relationship to somebody the viewer can no longer see, which is the
privacy rule the block exists to keep.

Concurrency is measured, not asserted: `tests/trust-postgres.test.ts` races two
creations at the circle boundary, two invitations for the last seat, two
invitations at the daily limit, and a block against an invitation, an acceptance
and an endorsement. Both suites also open the check-then-write window
deterministically — the repository pauses once, after the counterpart was resolved
visible and before the transaction opens, the block commits in between, and the
command must answer `found:false` with no row — so that path is proven by
construction rather than left to whatever the scheduler does. `tests/trust.test.ts`
runs the same races on the reference store.

## Consent, and what is append-only

`trust_consent_log` records each decision: it is written in the same transaction
as the row it describes, and the module exposes only an insert and two reads —
there is no update and no delete on the port. A block removes seats and
endorsements and leaves the record that they were consented to, because the log
is evidence of what happened, not a mirror of the current state.

The consent line's `circle_id` deliberately carries no foreign key: a consent
survives the deletion of the circle it was given in. The consent entries that
name an identity are `ON DELETE SET NULL`, so an erased identity leaves the
record behind with no name on it.

## What is out of scope here

- No event is published. Nothing consumes the graph yet, and a contract written
  before a consumer exists is a contract with no evidence behind it.
- No MOVE or MARKET change: no file in those repositories was touched.
- No deployment, no hosting change, no live data migration, and no activation of
  Trust in a live product.
- `feat/trust-module` is a branch behind pull request #60, which stays open. The
  merge into `main` is a separate decision from this work.
