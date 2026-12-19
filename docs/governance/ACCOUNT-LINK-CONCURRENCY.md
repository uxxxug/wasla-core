# Account links: the concurrency contract of `POST /v1/account-links`

> **Status:** in force · **Effective:** 2026-12-12 · **Decisions:** [ADR 0027](../adr/0027-per-product-identity-and-account-links.md)
> (amendment 1), [ADR 0031](../adr/0031-account-link-review-cases.md) · **Code:** `src/modules/identity-access/account-links.ts`
> · **Tests:** `tests/account-link-race.test.ts`, `tests/account-links.test.ts`

The sibling document for MOVE's `POST /identity/link` is
[`IDENTITY-LINK-CONCURRENCY.md`](IDENTITY-LINK-CONCURRENCY.md). This one covers the
cross-product account-link layer.

## 1. Expected behaviour

| Concurrent requests | Answer |
|---|---|
| Two (or N) identical links of one account on one verified channel | exactly one `201`, every other answer `200` with the same `account_link_id`; one `account_link` row, one channel identity, no review case |
| One account, two different channels | one `201`, one `409 account_linked_elsewhere` naming the winner's link, one review case; the loser's channel identity is never created |
| Two accounts of one product on one channel | one `201`, one `409 identity_linked_elsewhere`, one review case |
| Two products, one channel | two `201`s on the same identity; nothing merged, no review case |
| Retry after the race settled | `200`, no audit, outbox or row written |

## 2. The defect that was observed

`tests/account-links.test.ts › settles two racing links of one account to one row`
fires two identical links with `Promise.all` and expects `[200, 201]`. It was
observed to answer **`[201, 409]`**. Measured on PostgreSQL 18.7 (local) at
`main` `743920c`: **1 failure in 20 runs** of that test alone, and on the same
code the stepped test below fails on its **first iteration, every time**
(deterministic). An 8-way identical herd also produced a `409` with no stepping.

## 3. Root cause (proved by a stepped trace, not inferred)

`AccountLinkService.attemptLink` decided on reads that were **separate autocommit
statements on the pool**: `findLink(channel)`, then `findActiveAccountLink(account)`.
Under READ COMMITTED each statement has its own snapshot. Trace recorded by the
stepped test on the pre-fix code (request B parked before its second read, A let
go, B released once A had answered):

```
 41 B [  ] findLink(telegram,tg-race-0) -> none                  snapshot 1: nobody owns the channel
 42 B [  ] PARKED before findActiveAccountLink
 47 A [  ] findLink(telegram,tg-race-0) -> none
 48 A [  ] findActiveAccountLink(wasla-market,mkt-race-0) -> none
 49 A [tx] BEGIN
 50 A [tx] insertIdentity()   51 insertPrincipal()   52 insertLink()   53 insertAccountLink()
 54 A [tx] COMMIT                                                  A answers 201
 55 B [  ] RELEASED findActiveAccountLink
 56 B [  ] findActiveAccountLink(wasla-market,mkt-race-0) -> 3281a7ee   snapshot 2: A's link
 57 B [  ] findActiveReviewCase(...) -> none
 58 B [tx] BEGIN   59 insertReviewCase()   60 COMMIT               B answers 409 + review case
```

B combined "no identity owns this channel" (snapshot 1) with "this account is
linked to identity X" (snapshot 2). `identity` was `undefined`, so
`existing.identity_id === identity.identity_id` was false and the code took the
`account_linked_elsewhere` branch: a **false 409** and a **review case opened for
a conflict that does not exist** (ADR 0031 queue pollution).

Why the existing guard missed it: the bounded retry on `RACE_KEYS` only fires on a
unique-key violation. On this path B never reaches a write, so no key fires.
Isolation level, constraints and indexes were inspected and are correct
(`account_link_account_active_key`, `account_link_identity_active_key`,
`identity_link_channel_type_external_id_key`, `principal_identity_id_key`); the
defect was the decision being made across snapshots, not a missing constraint.

## 4. The fix, and why at this layer

The decision now runs **inside one transaction** that first takes
`pg_advisory_xact_lock(hashtextextended('account_link:' || key, 0))` on two keys,
in sorted order — `account:<system>:<account_id>` and
`channel:<channel_type>:<external_id>` — and every read is on that
transaction's connection (`lockAccountLinkKeys`, plus an optional scope on
`findLink`, `getIdentity`, `findActiveAccountLink`,
`findActiveAccountLinkForIdentity` in both backends).

- Any two calls that can disagree about one account or one channel share a key,
  so they are decided one after the other; after the lock, every READ COMMITTED
  statement sees everything the previous holder committed. The cross-snapshot
  combination in §3 cannot be formed.
- Sorted acquisition means two calls naming the same two keys cannot deadlock.
- What no shared key covers — two different channels of one person linking two
  accounts of one product — is still settled by `account_link_identity_active_key`;
  the loser's existing bounded `RACE_KEYS` retry then re-reads under the locks and
  answers a real `409`. That retry existed before and is unchanged; no retry was
  added.
- A refusal stages nothing. The review case is opened after the decision's
  transaction commits (releasing the locks), in its own transaction, exactly as
  before, so ADR 0031's idempotent opening is untouched.
- The memory backend implements the same lock (per-key queue released when the
  journal settles), so both backends keep one contract.
- No route, request, response, status code, event, migration or contract changed.

Why not SERIALIZABLE or REPEATABLE READ: a single consistent snapshot would stop
the false 409, but the loser would then insert, fail on a unique key or a
serialization error and need a retry to learn the answer. The lock makes the
loser wait for the answer instead of guessing and retrying, and costs one
advisory lock per key on a path called once per account.

Trace of the same stepped scenario after the fix — B holds the keys, A blocks on
them (the gate observes A waiting in `pg_stat_activity`), B commits, A reads B's
committed link:

```
 41 B [tx] BEGIN   42 lockAccountLinkKeys()   43 findLink(...) -> none
 44 B [  ] PARKED before findActiveAccountLink
 49 A [tx] BEGIN                                    A now waits on B's advisory lock
 50 B [  ] RELEASED findActiveAccountLink
 51 B [tx] findActiveAccountLink(...) -> none   52-55 inserts   56 COMMIT    B answers 201
 57 A [tx] lockAccountLinkKeys()   58 findLink -> 909495bd   59 getIdentity -> 28d0a892
 60 A [tx] findActiveAccountLink -> bcc6ce9b   61 COMMIT                    A answers 200
```

## 5. The deterministic test

`tests/account-link-race.test.ts` wraps the identity repository and the
transaction boundary in a recorder that logs every read, write, `BEGIN`,
`COMMIT` and `ROLLBACK` with the request it belongs to, and parks one chosen call
of request B. A is started only after B is parked. B is released when A has
answered **or** when PostgreSQL reports a session of the test database waiting on
a lock — a state, not a timer — so the interleaving is the test's choice on both
the old and the new code. Six scenarios, each repeated
`WASLA_RACE_ITERATIONS` times (default 25) per run: the identical pair, a real
conflict on one account, two accounts on one channel, two products on one
channel, an 8-way identical herd (unstepped), and a retry after the race. Each
asserts status codes, one row, the channel identity count, the review-case count
and the audit count. Set `WASLA_RACE_TRACE=<file>` to write the first trace.

Every stepped scenario also asserts that the interleaving really happened:
B was parked inside its decision (holding the keys), and A was observed blocked
on B's keys before B was let go (`expectSerialisedByLock`). Without that, a
renamed repository method or a lock that never blocks would turn each scenario
into two sequential calls that pass for the wrong reason. After every iteration
the test also asserts that no advisory lock is still held by any session of the
test database (`pg_locks`).

Added in review (PR #118):

| Scenario | Asserts |
|---|---|
| Two channels of one person, two accounts of one product (disjoint keys) | the locks do not serialise them; `account_link_identity_active_key` refuses the loser's write, the bounded retry re-reads and answers a real `409 identity_linked_elsewhere`, one row, one case |
| Error thrown inside the decision (injected at the write) | `500`, `ROLLBACK`, no row, no audit, no outbox, no lock held, the next call is not blocked |
| Waiter cancelled by the database (`pg_cancel_backend` while waiting on the lock) | the waiter rolls back, the holder still decides alone (`201`), one row, no lock held |
| Holder's connection killed (`pg_terminate_backend` while idle in transaction) | the server frees its locks, the waiter decides (`201`), the holder answers `5xx`, the process stays up, the pool stays usable |
| Memory backend, same stepped scenarios + herd + injected failure | same answers as PostgreSQL; gate = A queued inside `lockAccountLinkKeys` behind B's key |

### 5.1 Release of the locks on every path

`pg_advisory_xact_lock` is released by `COMMIT`, `ROLLBACK` or the end of the
session, so the question is only whether every path ends the transaction.
`PgTransactionBoundary.run`: success → `COMMIT`; any throw inside the work
(including `notFound`, store errors, unique violations) → `ROLLBACK`; then the
client is released in `finally`. Found in review: a checked-out client whose
backend died while no query was in flight emitted an unhandled `error` event
and **killed the process** (measured: uncaught `57P01` in the holder-killed
test). The pool only listens for errors on idle clients. Fixed in
`watchCheckedOut` (`src/platform/persistence/postgres.ts`): the error is
recorded, and the client is released *with* it, so the pool destroys it; a
failed `ROLLBACK` is treated the same way, so a client whose transaction could
not be ended is never lent out again still holding it. Memory: the journal's
`settle` runs on commit and on rollback, which runs every release hook.

### 5.2 Deadlock freedom

Every link decision takes exactly the keys `{account:…, channel:…}`,
de-duplicated and in one total order (string sort), before any read or write,
and takes no other lock until its staged writes. Two decisions sharing a key
therefore wait in key order and cannot form a cycle among advisory locks. The
writes after the locks can wait only on another decision's uncommitted
unique-index entry; that decision already holds all of its advisory locks and
never waits on an advisory lock again, so a write-wait cannot close a cycle
either. The review case is written after the decision's transaction ends.
Residual: the server locks the 64-bit `hashtextextended` of each key, so two
distinct keys could collide; a cycle would need two such collisions arranged
crosswise, and PostgreSQL's deadlock detector would then abort one transaction
with `40P01` (an error, not a hang). Tested by the herd (8 identical decisions)
and by every stepped scenario finishing, with no lock left behind.

The memory lock is a per-key FIFO promise queue, keys de-duplicated (it is not
re-entrant, unlike the advisory lock) and taken in the same order.

The same rule holds for the paths added later (ADR 0035, `#152`): every path
takes all its account-link keys in **one** `lockAccountLinkKeys` call, so the
total order is `account:` < `channel:` < `legacy:`, and none locks a key that
sorts before one it holds. MOVE's legacy erasure broke this on `adc5064`
(`legacy:` first, then `channel:` in a second call) and crossed
`registerIdentity`'s `[channel, legacy]`; it now reads first, locks once and
re-reads under the lock. `tests/account-link-lock-order.test.ts` drives the
crossing and records every path's lock sequence.

## 6. Stability record

| What | Code | Runs | Result |
|---|---|---|---|
| `settles two racing links…` (luck-based, unchanged expectation `[200, 201]`) | `main` `743920c` (before) | 20 | **1 failed** (`[201, 409]`) |
| `tests/account-link-race.test.ts` stepped | `main` `743920c` (before) | 1 | **failed on iteration 0** (deterministic) |
| `tests/account-link-race.test.ts` stepped, 17 tests, `WASLA_RACE_ITERATIONS=250` | PR #118 + review fixes | 2 full runs = 500 iterations of each of the 5 looped PostgreSQL scenarios and 5 looped memory scenarios (5,000 stepped/herd decisions per backend), plus the single-shot tests twice | **0 failed** |
| `settles two racing links…` (luck-based, unchanged expectation `[200, 201]`) | PR #118 + review fixes | 50 | **0 failed** |
| Mutation: advisory lock replaced by a no-op | review | 1 run | 8 PostgreSQL tests fail (`expectSerialisedByLock` / statuses) — the tests detect a missing lock |
| Mutation: memory lock does not wait | review | 1 run | 4 memory tests fail |
| Mutation: `PgTransactionBoundary` without `watchCheckedOut` | review | 1 run | uncaught `57P01` kills the worker (run fails) |
| Mutation: memory lock without key de-duplication | review | 1 run | repeated-key test times out (self-wait) |

An earlier version of this table had two placeholder rows (`STABILITY_AFTER`,
`STABILITY_BEFORE_LUCK`) and no "after" measurement, although the PR text cited
a 200+ run record here. The rows above replace them with measured runs.

Environment: PostgreSQL 18.7 local (`initdb`, defaults; review runs on 2026-12-13 with 2 CPUs shared), Node 26.15.0; CI runs
the same files on PostgreSQL 17 in `Verify against PostgreSQL`.

## 7. First contact: `POST /v1/identities` (2026-12-16)

**Observed.** Core `main` `9c6ae5f`, CI run 49735968672, job *Consumer compatibility (wasla-market
core-e2e)*: Market's S18 (`packages/core-client/src/__tests__/core.integration.test.ts:148`) sends eight
simultaneous `POST /v1/identities` for one new Telegram account and failed with `core circuit is open`.
Reproduced locally against the same build: 40 rounds of 8 gave `{200: 14, 201: 15, 500: 91}` (plus 429s
once the 120/min write budget ran out). Each 500 opens Market's breaker by one step; five open it.

**Root cause.** `IdentityService.registerIdentity` read the link with `findLink` outside any
transaction, then inserted identity, principal and link in a transaction that took no lock. Every caller
that read "no link" before the winner committed inserted too, and lost on
`UNIQUE (channel_type, external_id)` (`identity_link_channel_type_external_id_key`). Nothing caught that
error on this path, so it reached the router as `500 internal`.

**Fix.** The fast-path read is unchanged. The write transaction first takes
`lockAccountLinkKeys(scope, ["channel:<type>:<external_id>"])`, the same key `attemptLink` (§4) takes for
a channel, then re-reads the link on the transaction's connection. If a link exists, the transaction
stages, emits and audits nothing, and the caller answers `200, created: false` with the winner's identity.
Because the key is shared with `attemptLink`, a first contact and an account link that creates the same
channel are serialized too. The insert-and-retry approach (`RACE_KEYS`, `isRace`) used by event delivery
was not chosen here: it needs backoff timing to converge, where the lock makes the order deterministic.

**Isolation assumption.** The re-read after the lock works because CORE runs at READ COMMITTED (PostgreSQL's default: `PgTransactionBoundary` issues a plain `begin`, `postgres.ts:98`, so a raised `default_transaction_isolation` on the database or role would break it too): each
statement takes a new snapshot, so the statement after the lock is granted sees the winner's commit. At
REPEATABLE READ or SERIALIZABLE the snapshot would date from the lock statement itself, the loser would
read "no link" and fail on the unique key again. The comment at the lock in `service.ts` says this, and the
herd tests are what would catch it.

**No longer applicable (2026-12-19, ADR 0037).** `identity_legacy_idx` (`source_system, legacy_id`)
was dropped by migration 0037 and no path writes a `legacy_id`, so the race it allowed between two
channel accounts carrying the same `legacy_id` cannot happen any more.

| What | Code | Runs | Result |
|---|---|---|---|
| New herd tests (PostgreSQL + memory) | `main` `9c6ae5f` (before) | 1 | **2 failed**: `[201, 500 ×7]` |
| `tests/account-link-race.test.ts`, 19 tests, `WASLA_RACE_ITERATIONS=250` | this fix, PostgreSQL 17.12 | 1 | 19 passed |
| same | this fix, PostgreSQL 18.7 | 1 | 19 passed |
| Mutation: the new lock removed | this fix | 1 | both herd tests fail `[201, 500 ×7]` |
