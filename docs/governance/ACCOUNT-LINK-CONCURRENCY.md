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

The file is PostgreSQL-only (it needs `pg_stat_activity` to observe the lock
wait); the memory backend's lock is covered by the full `account-links` suite
running on both backends.

## 6. Stability record

| What | Code | Runs | Result |
|---|---|---|---|
| `settles two racing links…` (luck-based, unchanged expectation `[200, 201]`) | `main` `743920c` (before) | 20 | **1 failed** (`[201, 409]`) |
| `tests/account-link-race.test.ts` stepped | `main` `743920c` (before) | 1 | **failed on iteration 0** (deterministic) |
| STABILITY_AFTER | | | |
| STABILITY_BEFORE_LUCK | | | |

Environment: PostgreSQL 18.7 local (`initdb`, defaults), Node 26.15.0; CI runs
the same files on PostgreSQL 17 in `Verify against PostgreSQL`.
