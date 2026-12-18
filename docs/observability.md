# Operating CORE: metrics and ingress rate limiting

Milestone 8. This document is the contract for what CORE tells an operator about
itself, and for what it refuses to tell anyone.

The question the milestone actually asks is not "is there a `/metrics`
endpoint". It is: **can somebody on call answer, from inside the system, how much
work arrived, how much was refused, how much is waiting, how much is retrying,
how many leases expired, what failed for good, how big the notification backlog
is, and how many financial decisions are queued — without learning anything they
must not learn and without a second source of truth appearing next to the
database.**

## What was added, and what deliberately was not

There is **no middleware layer** in CORE. `Router.handle()` is the single funnel
every HTTP request passes through, so both the instrumentation and the limiter
live there. Adding a middleware abstraction to host them would have been an
architecture change bought with nothing: one call site does not need a pipeline.

There is **no metrics abstraction** either. One registry class, one declared
catalogue, one renderer. No adapter interface, no pluggable exporter, no tracing
layer — nothing in CORE consumes those today, and an unused abstraction is a
maintenance cost that looks like foresight.

## Exposition format

**Prometheus text exposition, version 0.0.4**, served from a single
`GET /metrics` as `text/plain; version=0.0.4; charset=utf-8`.

Chosen because it is the format for which a consumer already exists in every
plausible deployment, it is machine-parseable without a schema, it carries type
and help metadata inline, and it needs no client library. The alternative —
inventing a JSON shape — would have required writing the consumer as well.

The exposition is:

- **deterministic**: metrics render in catalogue order, label sets in insertion
  order within a metric, so two scrapes of unchanged state are byte-identical.
  A diff between scrapes is signal, not noise.
- **free**: rendering walks in-memory maps. No query, no lock, no transaction,
  no allocation proportional to traffic.
- **read-only**: the scrape changes no state. Asserted in
  `tests/observability.test.ts` by snapshotting the outbox, inbound events,
  notifications, audit trail and reconciliation queues around repeated scrapes.

Note the one thing a scrape *does* do: it counts itself, like any other request.
`core_http_requests_total{route="/metrics"}` therefore grows by one between two
consecutive scrapes. That is the honest answer — the scrape is a request — and
the test asserts exactly that difference and nothing else.

### Who may scrape it

`/metrics` is **unauthenticated and system-level**. This is safe only because the
exposition contains no tenant, no identifier and no secret (see *Privacy*), and
it is correct only if the endpoint is not reachable from the public internet.
Where CORE's HTTP surface is exposed is **B-5**, still undecided. Until B-5 is
decided, the deployment must keep `/metrics` on an internal network or behind the
same boundary as `/health` and `/ready`. Recorded, not assumed away.

## The metric catalogue

Declared in `src/platform/observability/metrics.ts`. The registry **refuses** any
metric name that is not in the catalogue, and any label set that is not exactly
the declared one — a missing label, an extra label and a typo are all test
failures rather than a mystery series in somebody's dashboard.

### Ingress

| Metric | Type | Labels | Answers |
| --- | --- | --- | --- |
| `core_http_requests_total` | counter | `route`, `method`, `status` | how much arrived, and what the outcome distribution is |
| `core_http_request_duration_seconds` | histogram | `route`, `method` | how long the edge takes, per route |
| `core_http_rate_limited_total` | counter | `rate_class`, `subject_kind` | how much was refused for asking too often |

`route` is the **route template** (`/v1/fulfillments/:fulfillment_id`), never the
concrete path. An unmatched path becomes the literal `unmatched`: an unknown path
is attacker-controlled text, and using it as a label would let a caller create
unbounded series at will. `status` is the exact numeric status, because "how many
401s" and "how many 500s" are different questions and a success/failure boolean
cannot answer either.

### Workers

| Metric | Type | Labels | Answers |
| --- | --- | --- | --- |
| `core_worker_claims_total` | counter | `worker` | how many items were leased |
| `core_worker_outcomes_total` | counter | `worker`, `outcome` | what happened to them |
| `core_worker_item_duration_seconds` | histogram | `worker` | how long one item takes |

`worker` ∈ `outbox_relay`, `inbound_dispatcher`, `event_delivery`,
`notification`. `outcome` ∈ `completed`, `retried`, `failed_permanent`, `fenced`,
`reclaimed`.

`retried` and `failed_permanent` are separate counters because they are separate
operational facts: a retry is the system working, a permanent failure is work
that will never happen unless a person acts. `fenced` is an acknowledgement
refused because the claim token was stale, and it must never be counted as a
completion, or the counters would claim one message was delivered twice. Since
B-26 all four workers can emit it; until then only `notification` could, because
only that table had a token to match on. `reclaimed` is a lease that expired and was taken back — it
is now reported by all four workers, not only the notification dispatcher (B-24,
resolved below). It is the counter that separates a crash-looping worker from a
bad payload: both leave work undone, but only one of them is your fault.

A `reclaimed` item is **not** charged an attempt. Nobody observed it fail, so
`attempts` is left alone and the row does not move towards its dead-letter limit.
Recovery is bounded by a **second, separate counter** instead: `reclaims`, with
its own limit of three (B-25, resolved below). The two budgets never touch each
other, so `retried` and `reclaimed` stay readable — but a row that is abandoned a
fourth time is dead-lettered and counted as `failed_permanent`, not as another
`reclaimed`. A queue that keeps reporting `reclaimed` is still recovering; once it
reports `failed_permanent` it has stopped trying, and a person has to look.

`failed_permanent` on the delivery worker now covers a third case that is neither a
subscriber's refusal nor an exhausted recovery budget: a delivery **suppressed**
because its subscription was deactivated (B-28). It gets no outcome of its own,
because from the queue's point of view the delivery ended permanently without being
delivered, which is what the counter already means — and a metric vocabulary that
grows a label per reason ends up with a label per line of code. The distinction is
carried where it is actionable instead: `DeliveryWorkerResult.suppressed`, and
`last_error` on the row. A suppression is not charged an attempt, for the same
reason a `reclaimed` item is not: nothing was sent, so there is no observed failure
to record.

Item duration is measured with `process.hrtime.bigint()`, not with the injectable
domain clock: a test that freezes time must still be able to advance leases
without producing fictional latencies.

### Queue depth and the financial queues

| Metric | Type | Labels | Answers |
| --- | --- | --- | --- |
| `core_queue_depth` | gauge | `queue`, `state` | how much work is waiting |
| `core_reconciliation_depth` | gauge | `queue` | how many financial situations need a human |
| `core_sample_timestamp_seconds` | gauge | — | when the gauges above were last true |
| `core_sample_failures_total` | counter | — | how often sampling itself failed |

`queue` ∈ `outbox`, `inbound` (accepted inbound events), `event_delivery`,
`notification`.
`state` is that queue's own status vocabulary plus `retrying`, `in_flight` and
`abandoned`.

**`retrying`, `in_flight` and `abandoned` are derived, not stored.** No table has
any of those statuses, and all three are cuts through the pending rows — subsets
of `pending`, never additions to it, so summing every state double-counts:

| state | derivation | what it means |
| --- | --- | --- |
| `retrying` | `pending and attempts > 0` | it failed and asked to be tried again |
| `in_flight` | `pending and claimed_at is not null and next_attempt_at > now` | a worker is holding it right now |
| `abandoned` | `pending and claimed_at is not null and next_attempt_at <= now` | a worker took it and never came back |

All three are computed inside the same aggregate query on both backends, cut at
the injected clock rather than at `now()` so a fixed clock in a test moves the
store and the worker together, and asserted identically for both backends — the
gauge cannot describe a state the system does not have (B-12).

**`abandoned` is the gauge to alarm on.** A healthy queue holds a few rows
`in_flight` for milliseconds at a time and abandons none. A non-zero `abandoned`
that does not clear on the next worker tick means recovery itself is not running.
Note that a row is only counted `abandoned` until the next tick reclaims it; the
durable record of how often this happens is
`core_worker_outcomes_total{outcome="reclaimed"}`, and the gauge is the snapshot.

`core_reconciliation_depth{queue}` covers `inconsistent`,
`pending_financial_decision` and `stale_holds` — the three existing
reconciliation queues, as **counts only**. It reports the size of a queue a human
has to work through. It does not report which tenant is in it.

### Why gauges need a timestamp, and why the scrape does not refresh them

The depth gauges come from aggregate queries, so they are refreshed by
`DepthSampler.sample()`, which the process that runs CORE calls on its own
cadence — **not** by the scrape. If the scrape refreshed them, every scrape would
be four-plus aggregate queries, monitoring frequency would become database load,
and the endpoint would fail exactly when the database is unwell, which is exactly
when it is needed.

The cost of that choice is staleness, so it is made visible rather than hidden:
`core_sample_timestamp_seconds` says when the gauges were last true, and
`core_sample_failures_total` counts sampling errors. A gauge with no fresh
timestamp is a gauge nobody should trust, and an operator can alert on the
timestamp itself. Sampling failures never propagate: a failed sample leaves the
previous values and the old timestamp in place rather than publishing zeros,
because a zero and "I could not look" are different facts.

Every declared state is always present, at zero when empty. "No dead rows" and
"the sampler is gone" must not look the same.

## Privacy: system-level only, deliberately

**Decision: every metric is system-level. No metric carries a tenant dimension.
There is no tenant-scoped metric, and the two are not mixed.**

The alternative — tenant-scoped metrics behind authorization — was rejected for
this milestone. Metrics are pull-based and coarse; making them per-tenant means
the exposition itself becomes tenant data, which then needs authorization at
scrape time, per-tenant filtering, and a rule for what an operator's own scrape
returns. A count is enough to leak: `core_http_requests_total{organization_id=…}`
tells any reader that a particular tenant exists, roughly how large it is, and
when it is having trouble. Per-tenant operational answers already exist, already
authorized, through the reconciliation and delivery endpoints.

Enforced, not merely intended:

- The catalogue is asserted to declare **no** dimension named for a tenant or an
  entity (`organization_id`, `fulfillment_id`, `event_id`, `recipient_id`,
  `subject_hash`, `path`, `address`, …). High cardinality and identifiability are
  the same problem here, and the assertion catches both.
- Every label **value** is checked against
  `/^[a-z0-9_.:\/-]{1,96}$/` and additionally rejected if it is uuid-shaped or a
  long opaque token-like run of characters. An email address, a phone number, an
  api key and a random id all fail. The rejection message never echoes the value
  it refused — a guard that logs the token it rejected has leaked the token.
- A full lifecycle test drives an event through ingress, dispatch, publication
  and a notification whose channel adapter fails with an error containing both
  the recipient's address and an api key, then asserts the exposition contains no
  token, no organization id, no order reference, no identity id, no address, no
  provider error text — and no uuid anywhere at all.

## Ingress rate limiting

### Where it lives

At the HTTP edge, in `Router.handle()`, **after route matching and before any
handler runs**. Not in domain services: a limit inside a service would be a
business rule with a status code attached, would fire for background work done on
nobody's behalf, and would have to be repeated in every service.

It does **not** participate in the request's transaction. The counter is one
statement of its own, taken on the pool, before any handler opens a transaction —
so a rolled-back request cannot refund budget, and a refusal cannot roll back
domain work.

**Background workers are not limited, by construction.** The outbox relay, the
inbound dispatcher, the delivery worker and the notification dispatcher are
invoked directly by the process that runs them and never pass through the router.
There is no exemption list to forget to update; there is no code path from a
worker to the limiter. A test asserts the workers keep draining while the edge is
refusing.

### The subject: what the limit counts against

| Kind | Key | When |
| --- | --- | --- |
| `credential` | sha256 of the presented bearer token | whenever an `Authorization: Bearer` header is present |
| `network` | sha256 of the client address (below), else the constant `unattributed` | only when there is no bearer token at all |
| `network` (ceiling) | sha256 of `ceiling:` + the client address | **every** bearer request too, at the class limit × `networkCeilingFactor` (default 10) |

**The client address (F-RL-1, 2026-12-15).** Before this, the first
`x-forwarded-for` entry was believed from anyone. The audit measured that a
caller rotating the header got 500 of 500 writes against a limit of 120, and
that 500 distinct garbage tokens got 500 of 500 too, because each token was a
fresh `credential` budget and each still cost a session lookup. Now:

- The socket peer is the client unless it matches `CORE_TRUSTED_PROXIES`, a
  comma-separated list of addresses or CIDR ranges (`10.0.0.0/8`, `fd00::/8`,
  IPv4-mapped peers such as `::ffff:10.1.2.3` match their IPv4 range) read by
  `src/platform/runtime/http.ts`. An entry that is neither refuses start-up.
  If the peer does not match, its forwarding headers are ignored.
- A trusted proxy's `x-forwarded-for` is read right to left, skipping trusted
  proxies, and the first untrusted entry is the client. An entry that is not an
  address stops the walk.
- A trusted proxy that sends an empty or missing `x-forwarded-for` (or one made
  only of trusted hops) is attributed to its own socket address. `x-real-ip` and
  `x-client-ip` are never read from a network peer: the client can send them
  too, and an earlier revision of this change fell back to `x-real-ip` there,
  which re-opened the rotation bypass (review round 1).
- An in-process caller of `Router.handle()` has no socket and keeps the
  reported-header reading. Only tests do this; production never does.
- A request that arrived on a socket whose address is unknown is not an
  in-process caller (F-RL-1b, 2026-12-16). Node reports `remoteAddress` as
  `undefined` once the socket is destroyed, and a client that sends a request
  and then resets the connection gets exactly that; before this fix the
  limiter then believed its `x-forwarded-for` (40 of 40 rotated requests
  admitted, limit 2). `nodeListener` now marks every request `network: true`,
  and such a request shares the `unattributed` bucket (and, with a token, the
  `ceiling:unattributed` ceiling) without reading any forwarding header.
- **An IPv6 caller is counted by its /64** (2026-12-18), both for the anonymous
  budget and for the credential ceiling (`budgetKeyFor`). A subscriber is
  normally handed a whole /64, so keying on the full /128 let one host rotate
  source addresses inside its own prefix and get a fresh budget per request.
  The prefix is taken from the expanded form, so differently written forms of
  one address are one key. IPv4 stays one address. Ranges whose low 32 bits
  carry an IPv4 address are not truncated: an IPv4-mapped address written in
  hex (`::ffff:cb00:7105`) is the same key as `203.0.113.5`, and `::/96`,
  `64:ff9b::/96` and `64:ff9b:1::/48` (NAT64) key on the full /128, so they
  never share one bucket with `::1` or with each other. Residual: a caller
  holding many /64s (a /48 or larger) still gets one budget per /64.
- Every credential request is also counted against a per-address ceiling under
  its own `ceiling:` namespace, so the ceiling never consumes the anonymous
  budget of the same address. The ceiling is counted only when the credential
  bucket admitted the request.
- **A request the ceiling refuses has still spent its credential budget.** The
  credential bucket is checked and incremented first; only then is the ceiling
  checked. So a client whose address is over the ceiling burns one unit of its
  own credential budget per refused attempt, and once the ceiling clears it may
  find that budget lower than its admitted traffic alone would explain. This is
  deliberate (one counter write per check, no refund path), and it is bounded by
  the credential's own limit.

Measured after the change (`createCoreApp` defaults, in-memory, one window):

| Scenario | Attempts | Not limited | Limited |
| --- | --- | --- | --- |
| Distinct garbage tokens from one peer | 2,000 | 1,200 | 800 |
| Rotating `x-forwarded-for` from one direct peer | 500 | 120 | 380 |

**Deployment note — required before any deployment behind a proxy:**
`CORE_TRUSTED_PROXIES` must name the proxy's addresses or range. If it is unset
behind a proxy, every socket peer is the proxy, so every client shares one
address: one anonymous budget for all anonymous callers, and — worse — one
per-address ceiling (class limit × 10) for **all** credential traffic together,
which turns the ceiling into a global limit on CORE. That is not "safe but
tight"; it is a self-inflicted outage at modest load. The value is a fact about
the host's network, not a code default: on the independent host it is the
reverse proxy's address (often `127.0.0.1`); on a platform proxy (Render, a load
balancer) it is the platform's documented egress range. No value is set here;
the owner records it in `docs/hosting-readiness.md` step D-4a.

The credential is the caller's logical identity: MARKET's credential and MOVE's
credential are different subjects, and two callers behind one NAT are still two
subjects. The network address is the fallback for genuinely anonymous traffic,
never the primary key, because an address is neither stable for one caller nor
unique to one caller. Traffic with neither is limited together under one bucket
rather than being exempt.

Only the **hash** is ever stored, logged or exported. Neither the token nor the
address appears in the counter table, the metrics, the response body or the
headers — and the metrics carry only `subject_kind`, never the hash, because a
per-subject label is a per-caller time series.

**Organization is deliberately not the key.** Resolving a token to an
organization requires a session lookup — a database read *before* the limiter,
which would mean a flood of invalid tokens still costs a query per request, the
exact thing the limiter exists to prevent. Per-credential is the strictest key
obtainable without paying that cost. A malformed or expired token is still a
`credential` subject for the same reason: discovering that a token is invalid is
itself work, and letting garbage tokens fall back to the shared network bucket
would let them dilute it.

### Policy

Fixed window, aligned to the epoch so every instance agrees on boundaries.
Limits are per subject, per route class, per window; they are constructor
arguments, never read from the environment, because CORE does not read
configuration — the composition root decides.

| Class | Routes | Default limit / 60 s |
| --- | --- | --- |
| `ingress_events` | `POST /v1/events` | 600 |
| `write` | any other non-GET | 120 |
| `read` | any other GET | 300 |
| `unmatched` | no route matched | 60 |

`/health`, `/ready` and `/metrics` are **never** limited. Throttling a health
check makes a healthy deployment look unhealthy for the wrong reason, and
throttling the scraper blinds monitoring exactly when a flood is in progress.
Those routes also advertise no `x-ratelimit-*` headers: they have no budget.

Route **class**, not route, because the class is both a policy key and a metric
label: one limit per route would be a policy nobody can reason about and
unbounded label cardinality.

Fixed rather than sliding: a fixed window is one atomic statement, a sliding
window is a durable log of request timestamps per subject that grows with
traffic. The known cost is the boundary burst — a caller can spend its budget at
the end of one window and again at the start of the next, so the true worst case
is twice the limit over a window boundary. Documented, bounded, accepted.

### What a refusal looks like

HTTP **429**, error code `rate_limited`, `retryable: true`:

```
HTTP/1.1 429
retry-after: 37
x-ratelimit-limit: 600
x-ratelimit-remaining: 0
x-ratelimit-reset: 1789000000

{ "code": "rate_limited", "message": "rate limit exceeded for this credential and route class",
  "details": { "retry_after_ms": 36512, "limit": 600 }, "retryable": true, "correlation_id": … }
```

- **429, never 500 and never a domain error.** A caller must be able to
  distinguish "you asked too often, wait" from "CORE is broken" from "your
  request was wrong". `rate_limited` is a first-class code in
  `src/platform/errors.ts` mapped to 429 and marked retryable, not a repurposed
  `unavailable`.
- `retry-after` in whole seconds, rounded up, minimum 1 (RFC 9110): a
  `retry-after: 0` invites an immediate retry that would be refused again.
  Obeying it is tested to actually work.
- `x-ratelimit-limit` / `-remaining` / `-reset` on allowed responses too, so a
  well-behaved client can slow down before it is refused.
- The message carries no subject, no hash and no address. The caller already
  knows who it is; anybody else reading the response must not learn it.
- Refused requests are still counted, so a caller that keeps hammering stays
  refused for the rest of the window instead of being let back in by its own
  excess.
- **A refused request changes nothing.** Tested by snapshotting fulfillments,
  ledger transactions, payment authorizations, outbox, inbox, inbound events,
  event deliveries, notifications and the audit trail around a refused request.
  It also does not consume the request's idempotency: the same event, resent in a
  fresh window, is accepted as a first delivery.

### Concurrency

The store contract is a single operation, `hit(key, window) -> post-increment
count`. It returns the count rather than a boolean so the decision belongs to the
policy, and — more importantly — so there is **no version of the code where a
`select` precedes an `update`**. That read-then-write shape is exactly the bug
found and fixed as **B-22** in the worker claim: two callers both reading 99 of
100 and both being allowed.

- Postgres: one `insert … on conflict … do update set hits = hits + 1 …
  returning hits`. The statement takes a row lock for its own duration, so
  concurrent callers at the boundary receive 100 and 101, never 100 and 100. Run
  on the pool, never inside the request's transaction scope.
- Memory: atomic because the increment contains no `await` and the runtime is
  single-threaded.

The memory limiter is correct **within one process only**. Two instances each
keep their own counters, so the effective limit becomes the policy times the
number of instances. That is why the Postgres store exists, and why the limiter
backend is bound to the persistence bundle rather than selected separately —
wiring the durable persistence next to an in-process limiter would silently
multiply every limit.

The concurrency guarantee is asserted on **real Postgres**: 40 requests issued
before anything is awaited, over a pool with `max: 16`, against a limit of 5 →
exactly 5 admitted, 35 refused, and the stored counter equal to 40. The test was
falsified against a deliberately racy read-then-write implementation of the same
store, which admitted all 40 — so the assertion is known to be capable of
failing.

### Housekeeping

Old windows are removed by `prune(before)`, an operator loop, never a request
path. The table only ever grows by one row per (subject, class, window) and old
rows are deletable without touching the live window; both are tested.

## Measured cost

`scripts/measure-ingress-overhead.mjs`, 20 000 requests per configuration
against the same no-op handler (Node 20, local Postgres 18):

| Configuration | mean | p50 | added at p50 |
| --- | --- | --- | --- |
| bare router | 10.1 µs | 7.95 µs | — |
| + metrics | 9.7 µs | 9.0 µs | ≈ +1 µs |
| + metrics + limiter (memory) | 13.7–15.7 µs | 12.8–14.3 µs | ≈ +5–6 µs |
| + metrics + limiter (Postgres) | ≈ 960 µs | ≈ 208 µs | ≈ +200 µs |

Read honestly: **the metrics are free** — one map lookup and two integer
increments per request, within run-to-run noise, and no query, lock or
transaction is added anywhere. The in-process limiter is a few microseconds. The
**shared** limiter costs one database round trip per request (≈ 0.2 ms at p50
here), which is the intrinsic price of a limit that holds across instances, and
is the reason the backend is a deliberate choice rather than a default. Nothing
in the sampler runs on a request path.

## What Milestone 8 does not do

- No tracing, no span export. Nothing consumes it, and `correlation_id` already
  threads through the audit trail and the event envelopes.
- No alert rules. Those belong to the deployment, not to CORE.
- No push, no gateway, no second store of derived state. The database remains the
  only source of truth; every gauge is a sampled view of it, timestamped so its
  age is visible.
- B-23, D-6, D-7 and D-8 are untouched. Any contract change belongs to a
  contracts cycle.

## B-24, resolved: lease expiry is countable for all four workers

**The defect.** The outbox relay, the inbound dispatcher and the delivery worker
carried their lease on `next_attempt_at`, which is also the scheduled-retry
field. One column, two meanings, and nothing on the row saying which. So when
such a row became claimable again, nothing distinguished "a worker died holding
this" from "this was scheduled to be retried now":
`core_worker_outcomes_total{outcome="reclaimed"}` was unreportable for three of
the four workers, a crash loop and a bad payload produced identical metrics, and
"what is in flight" and "what is stuck" had no answer at all.

**The fix.** A nullable `claimed_at timestamptz` on `outbox`, `inbound_event` and
`event_delivery` (migration 0014), which makes the overloaded column readable:

- `claimed_at is null` → `next_attempt_at` is a **retry schedule**.
- `claimed_at is not null` → `next_attempt_at` is a **lease expiry**.

`claimDue` now sets `claimed_at` and takes only rows where it is null, so an
expired lease is no longer silently re-served. A separate `reclaimExpired(now,
limit)` — mirroring the one the notification store already had — clears
`claimed_at`, makes the row due immediately (it has already waited out a whole
lease) and records `last_error = 'abandoned claim reclaimed after attempt N'`.
Every worker runs recovery **before** claiming, so a recovered row is picked up in
the same tick, and every acknowledgement clears `claimed_at`. A check constraint
per table refuses `claimed_at` on a row that is not pending, so a finished row
cannot be counted as in flight for ever even if a future writer forgets.

**What was rejected, and why.** A `processing` status would have changed what
every existing reader means by `pending` — a contract change to fix a metric. A
`claim_token` would give real fencing, but needs tokens threaded through every
acknowledgement on both backends; that was a bigger, separately reviewable change
and was recorded as its own blocker rather than smuggled in here. It has since been
done — see B-26 below.

**Deploying it.** Existing rows get `NULL`, meaning "not held". That is safe for
rows genuinely in flight when the migration runs: they keep their future
`next_attempt_at`, stay invisible until the lease would have expired anyway, and
are then claimed exactly as today. No downtime and no need to stop the workers.
The one cost is that claims held across the migration are not counted when they
are taken over. Rolling **back** is the opposite order: roll the code back first,
then the migration, because code that sets `claimed_at` against a schema without
the column fails every claim and stops all three queues.

## B-25, resolved: recovery is bounded, so a poison payload cannot loop for ever

**The defect.** B-24 made an expired lease countable, and deliberately did not
charge the recovered row an attempt: nobody watched it fail, so `attempts` — the
counter that drives both the backoff curve and the dead-letter limit — was left
alone. That left recovery unbounded. A payload that kills whichever worker
touches it produced exactly the loop the dead-letter limit exists to stop: claim,
crash, lease expires, reclaim, claim again, for ever, on a row that was never once
counted as having failed. The queue never drains and the metric that says so —
`core_worker_outcomes_total{outcome="reclaimed"}` — just keeps climbing.

**The fix.** A second budget with its own column: `reclaims integer not null
default 0` on `outbox`, `inbound_event` and `event_delivery` (migration 0015).
`reclaimExpired(now, maxReclaims, limit)` increments it, and on the increment that
passes `maxReclaims` (default 3, `DEFAULT_MAX_RECLAIMS` in
`src/platform/eventing/reclaim.ts`) it dead-letters the row in the same statement
instead of freeing it. It returns `{ reclaimed, dead }`, and the three workers
report those as `reclaimed` and `failed_permanent` respectively, plus a
`reclaim_exhausted` field on their result so a caller can tell an exhausted
recovery from an ordinary permanent failure without reading `last_error`.

The two budgets stay independent, which is the whole point:

| Counter | Incremented when | Bounds | Also used for |
| --- | --- | --- | --- |
| `attempts` | the work was tried and observed to fail | `maxAttempts` (5/5/8) | the backoff curve, and `retrying` |
| `reclaims` | a claim was abandoned and nobody reported anything | `maxReclaims` (3) | nothing else |

A row that fails four times and is abandoned twice is at `attempts = 4`,
`reclaims = 2`, and neither number has been distorted by the other.

**What was rejected, and why.** Incrementing `attempts` in `reclaimExpired` would
have been a two-word change and was the first thing tried on paper. It is wrong
twice: the backoff is `baseBackoffMs * 2 ** attempts`, so a crash loop would push
a healthy row into exponentially long delays it never earned, and `retrying` is
derived as `pending and attempts > 0`, so a row nobody had ever tried would be
reported as retrying. Charging the attempt at claim time — which is how the
notification store bounds the same loop with a single counter — was also rejected:
B-22 declined to change what `attempts` means for these three workers, and doing
it here would silently halve every effective retry limit in the system.

**Deploying it.** Existing rows get `0`, so every row in flight when the migration
runs gets a full budget; nothing is dead-lettered by the deploy itself. The limit
lives in the workers, not in the schema, so it can be tuned without a migration.
Rolling **back** is again code first, then the migration: code that writes
`reclaims` against a schema without the column fails every recovery. Rows already
dead-lettered by an exhausted budget stay dead — see `docs/replay.md` for what can
be brought back and what currently cannot.

## B-26, resolved: a claim stays exclusive for as long as it is held

**The defect.** B-22 made claiming exclusive at the instant it happens, B-24 made
an abandoned claim visible, B-25 bounded how often it may be recovered. All three
are about the moment of claiming. None of them said anything about the interval
after it, and that is where the last hole was:

1. worker A claims row R with a 30s lease, then stalls — a GC pause, a blocked
   syscall, a slow POST to a subscriber;
2. the lease expires, recovery frees R, worker B claims it and finishes it;
3. A wakes up and calls `markPublished` / `markProcessed` / `markDelivered`. Its
   statement names R by id and nothing else, so it applies.

A's acknowledgement describes an attempt that was abandoned, and it overwrites B's:
A's status, A's `last_error`, and for a delivery a `last_status` from a response B
never received. Two attempts happened and the row records the wrong one. The worst
version is a stale success on `inbound_event` — an event marked `processed` whose
live attempt actually failed, so it is never dispatched again and the failure is
invisible. `core_worker_outcomes_total{outcome="fenced"}` existed to count exactly
this refusal and, for three of the four workers, could only ever be zero.

**The fix.** `claim_token text` on `outbox`, `inbound_event` and `event_delivery`
(migration 0016) — the shape `notification` has had since 0012. `claimDue` stamps a
fresh v4 UUID and returns it on the record; every acknowledgement takes it as its
second argument and matches on it; recovery and every acknowledgement clear it. The
acknowledgements now return `boolean` — `false` means refused — and the three
workers report a `fenced` count on their result alongside the metric.

`src/platform/eventing/fencing.ts` holds the three pieces: `newClaimToken()`,
`isFenced(rowToken, fence)`, and `UNFENCED` for a caller that legitimately holds no
claim. There is exactly one such caller, the replay service: an operator advancing a
`dead` row was never a worker, and a fence that applied to every caller would have
broken the only recovery path this queue has. `UNFENCED` is a named constant rather
than a bare `null` so every unfenced acknowledgement in CORE is findable in one
search.

**What a fence does not do.** It does not prevent the duplicate side effect. If the
stalled worker already published to the bus or POSTed to a subscriber, that has
happened; delivery is at-least-once and stays at-least-once, and subscribers still
have to deduplicate on `event_id`. What the fence protects is the row: the recorded
status, error, response code and timestamps stay those of the attempt that actually
completed.

**The one transactional case.** The relay marks a row published inside the same
transaction that queues its fan-out deliveries — that is the dual-write the outbox
exists to prevent. There, returning `false` is not enough: the delivery rows are
already written in that scope. A refused `markPublished` therefore throws
`FencedError`, which rolls the fan-out back, and the relay's catch block checks for
it **before** the attempts arithmetic. A fence is not a failed publish: charging an
attempt and imposing a backoff would punish a row whose only problem is a worker
slower than its lease, and could eventually dead-letter an event the current claim
holder is publishing successfully.

**What was rejected, and why.** A `uuid` column would have been four bytes a row
cheaper than `text`, but `notification.claim_token` is `text` and one type for one
concept across four queues is worth more. Generating the token in the database
(`gen_random_uuid()`) would have put it outside the in-memory backend's reach and
made the two backends disagree about what a claim returns, which is B-12. A token
per row rather than per batch claim would cost one statement per row and refuse
nothing extra, since a batch is claimed and abandoned as a unit. And the strong
constraint — every claimed row carries a token — was rejected because it is false
for rows already claimed when the migration runs, and a backfilled token would fence
out a worker still doing real work.

**Deploying it.** Existing rows get `NULL`, meaning no token held. During the window
where the migration is applied and old code is still running, the old
untokenised acknowledgements still match, so nothing is refused and nothing breaks —
the fence is simply not in force for claims taken before the deploy. Rolling **back**
is code first, then the migration, because code that stamps `claim_token` against a
schema without the column fails every claim and stops all three queues.

**Non-zero `fenced` is a tuning signal, not a bug report.** It means workers are
routinely taking longer than their lease, so the lease is too short or the work is
too slow. It says nothing about the subscriber, the payload or the bus.


## Alerting and backup freshness (2026-12-12)

`deploy/observability/` holds the host's Prometheus configuration (`prometheus.yml`), 13 alert
rules (`alerts.yml`) with promtool unit tests (`alerts.test.yml`), and an Alertmanager
configuration whose only receiver is a placeholder: **nobody is paged until the owner names the
channel (BLOCKED-OPS-4, `docs/backup-dr.md` §9)**. The compose profile `observability` runs
Prometheus and Alertmanager on the literal `127.0.0.1` only (they have no authentication; the bind
address is hard-coded, not configurable, and `scripts/check-compose-exposure.mjs` fails CI if any
non-edge service leaves loopback), node_exporter publishes no port; `/metrics` stays off the
edge (B-5).

The rules use only names from the catalogue above plus three textfile metrics the backup scripts
write through node_exporter: `wasla_backup_last_success_timestamp_seconds`,
`wasla_backup_replica_last_success_timestamp_seconds{site}` and
`wasla_restore_drill_last_success_timestamp_seconds`. `scripts/check-alert-rules.mjs` (CI `verify`)
refuses a rule that names any other metric, so a typo cannot turn into an alert that never fires.
CI `container` runs `promtool check config` and `promtool test rules` with the pinned Prometheus
image, then boots the profile and checks that the API target is up, the 13 rules are loaded and
the backup taken in that job is visible.
