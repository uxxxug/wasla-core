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

## Refusals that prevent a wrong merge

| Situation | Answer |
|---|---|
| The account is already linked to a different identity | `409`, names the existing link |
| The verified channel's identity already links another account of the same product | `409`, names the existing link |
| The verified channel belongs to a suspended or merged identity | `409` |
| `web`, `partner_api` or any other basis | `400` |
| A person's credential, or a service CORE does not link for | `403` |

The only way out of a `409` is an explicit unlink with a reason, then a new
link. Both are audited (`account.linked`, `account.unlinked`), naming the service
principal, the system, the identity and the basis channel type, never the
identifier itself.

## Guarantees in the database

- `account_link_account_active_key`: one active link per `(system, account_id)`.
- `account_link_identity_active_key`: one active link per `(identity_id, system)`.
- `account_link_transition`: a link only moves `active → unlinked`.
- `account_link_no_delete`: links are never deleted.
- Row-level security is enabled, as on every CORE table.

Both backends enforce the same rules; `tests/account-links.test.ts` and the
check, foreign-key, uniqueness and trigger parity suites run them against the
reference store and PostgreSQL.
