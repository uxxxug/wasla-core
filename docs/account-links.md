# Account links — how a product's account becomes a CORE identity

Owner decision 2026-12-12, ADR 0027. MOVE PRO, MARKET and TRUST each own their
accounts, sessions and permissions. CORE records which product account is which
CORE identity, so the products can share facts about one person (a rating, a
trust relationship, a payment, a notification) without sharing accounts.

## Three things kept apart

| Thing | Owner | Where |
|---|---|---|
| The account (sign-in, profile, roles inside the product) | the product | its own database |
| The cross-product identifier | CORE | `identity.identity_id` |
| The link between them | CORE | `account_link` (migration 0026) |
| Sessions and permissions inside a product | the product | its own auth |

## Calling it

Every route needs the product's own CORE service credential: the `service` role
and `service_name` = `wasla-market`, `wasla-move` or `wasla-trust`. The product
is taken from the credential; a body naming a `system` is refused with `400`.

```
POST /v1/account-links
{ "account_id": "WS-1042", "channel_type": "telegram",
  "external_id": "123456789", "verified_at": "2026-12-12T08:59:00Z" }
→ 201 { account_link_id, identity_id, system, account_id, basis_channel_type,
        basis_verified_at, status: "active", linked_at, unlinked_at: null,
        created: true, identity_created: true|false }
```

- `channel_type` is `telegram`, `phone` or `email`, and `external_id` is the
  exact identifier the product verified (signed Telegram initData, an OTP). It is
  matched exactly; surrounding spaces are refused rather than trimmed.
- `verified_at` cannot be more than five minutes ahead of CORE's clock.
- If a CORE identity already has that verified channel, the account is linked to
  it; otherwise CORE creates one (`source_system` = the product) and emits
  `core.identity.verified`, in the same transaction.
- A repeat with the same facts answers `200` with the same link and writes
  nothing.

`GET /v1/account-links/{account_id}` answers the caller's own product's active
link, or `404`. The same `account_id` in another product is another account.

`POST /v1/account-links/unlink { account_id, reason }` ends the active link. The
row is kept with `status: "unlinked"` and `unlinked_at`; a repeat answers `404`.

## Erasing the contact basis (ADR 0035)

When a product erases the person behind one of its accounts, it calls:

```
POST /v1/account-links/erase { "account_id": "WS-1042", "reason": "..." }
→ 200 { account_id, system, link_ended, erased_account_links, erased_review_cases,
        erasure_complete, erased_identity_links, retained_identity_links }
```

- The active link ends (audited as `account.unlinked`).
- Every link row and review case of that account has its raw channel identifier
  replaced with `erased:<row id>`. The rows stay as history.
- The identity's channel link is erased too, unless another product still has an
  active link on it. One product never erases what another still relies on. (A
  `legacy_id` no longer retains a channel: the legacy-identity bridge was removed
  on 2026-12-19, owner decision §6.2, ADR 0037.)
- A repeat, or an account CORE never saw, answers `200` with zero counts.
- A channel link that something else still holds is listed in
  `retained_identity_links` with `reason` (`active_link:<system>`) and no value, and `erasure_complete` is `false`. Call the erasure
  again later (for example after the other product unlinks): Core re-checks the
  link and erases it once nothing holds it.
- `503 unavailable` (retryable): a review case of the account kept moving while
  it was erased. Nothing was written; retry.
- A basis starting with `erased:` is refused with `400` on link.
- After erasure, the same channel linked again creates a new identity.

Migration 0034 enforces the markers in the database: an erased link is final,
and an erasure of a review case changes nothing but its channel identifier.

## Refusals that prevent a wrong merge

| Situation | Answer |
|---|---|
| The account is already linked to a different identity | `409`, names the existing link and the review case |
| The verified channel's identity already links another account of the same product | `409`, names the existing link and the review case |
| The verified channel belongs to a suspended or merged identity | `409`, with the review case |
| `web`, `partner_api` or any other basis | `400` |
| A person's credential, or a service CORE does not link for | `403` |

The only way out of a `409` is an explicit unlink with a reason, then a new
link. Both are audited (`account.linked`, `account.unlinked`), naming the service
principal, the system, the identity and the basis channel type, never the
identifier itself.

## Concurrent requests

Two requests that name the same account or the same verified channel are decided
one after the other: each decision takes a transaction-scoped advisory lock on
both keys and reads on its own transaction. So identical concurrent links answer
one `201` and `200`s with the same link, and a `409` is only ever a conflict that
exists in committed data. Contract, traces and stability record:
[`docs/governance/ACCOUNT-LINK-CONCURRENCY.md`](governance/ACCOUNT-LINK-CONCURRENCY.md).

## The conflict becomes a review case (ADR 0031)

A `409` is not a dead end. The same request that refuses the link opens an
`account_link_review_case` and returns its `review_case_id`, so the product has
a stable case to quote and support has something to work from. Opening is
idempotent: a repeated conflict finds the live case and writes nothing, and two
concurrent refusals produce one case.

```
GET  /v1/account-link-review-cases?status=open&limit=50   (reviewer queue)
GET  /v1/account-link-review-cases/{id}                   (owning product or reviewer)
POST /v1/account-link-review-cases/{id}/assign            { reviewer_principal_id }
POST /v1/account-link-review-cases/{id}/information-request { reason }
POST /v1/account-link-review-cases/{id}/information-response { reason }
POST /v1/account-link-review-cases/{id}/decision          { decision, reason }
POST /v1/account-link-review-cases/{id}/appeal            { reason }
```

- **Who reviews:** the `platform_admin` and `support_agent` roles. A reviewer
  assigns themselves; only a platform admin assigns someone else. Only the
  assigned reviewer decides.
- **States:** `open → in_review ⇄ awaiting_information → resolved_upheld |
  resolved_dismissed → reopened → in_review`. A decision while information is
  outstanding, or before assignment, is refused.
- **Appeal:** the owning product or a reviewer may reopen a resolved case within
  72 hours of the decision, with a reason. After that the case is closed. A
  reopened case keeps the decision it appeals.
- **Isolation:** a product reads only its own case. Another product's case
  answers the same `404` as one that does not exist, and ownership is checked
  before state so a status error cannot confirm it exists.
- **Nothing is merged or unlinked.** The review module writes no
  `account_link` row. A decision is a finding; changing a link stays the
  product's explicit, separately audited call to the unlink and link routes.
- **Audit:** `account_link_review.opened`, `.assigned`, `.information_requested`,
  `.information_provided`, `.decided`, `.appealed`, each appended once with the
  previous and next status. Opening also emits
  `core.identity.account_link_review.opened.v1` through the outbox in the same
  transaction.

## Guarantees in the database

- `account_link_account_active_key`: one active link per `(system, account_id)`.
- `account_link_identity_active_key`: one active link per `(identity_id, system)`.
- `account_link_transition`: a link only moves `active → unlinked`.
- `account_link_no_delete`: links are never deleted.
- `account_link_review_active_key`: one live review case per `(system, account_id)`.
- `account_link_review_transition`: a case follows the closed state table above;
  its identity, evidence and decision columns are immutable, and the decision
  columns change only on a transition into a resolved status.
- `account_link_review_no_delete`: review cases are never deleted.
- Row-level security is enabled, as on every CORE table.

Both backends enforce the same rules; `tests/account-links.test.ts`,
`tests/account-link-review.test.ts` and the check, foreign-key, uniqueness and
trigger parity suites run them against the reference store and PostgreSQL.
