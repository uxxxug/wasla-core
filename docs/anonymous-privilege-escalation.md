# The membership grant nobody had to prove they were allowed to make

Milestone 29. Branch `http-auth-order`. Reserved before any edit; the measurement
below was taken on `main` at `a5ab512`.

## How it was found

Milestone 28 closed with a note that it said nothing about *which documented
refusal statuses are actually reachable*. So this cycle started by driving all 52
operations with no credential and comparing what came back against what the
contract documents. Two things came out of that census.

The first was ordering, which is what the milestone was reserved for: `401` is
documented on 2 of 52 operations while 49 refuse an anonymous caller, and on 24
write routes an anonymous request answers `400` about the body rather than `401`,
because `parseBody` runs in the router and authentication runs inside the handler.

The second was found while listing which routes authenticate at all — a scan for
handlers that never call `requirePrincipal`, `bearer()` or
`identity.authenticate`. It returned five: `GET /metrics`, `POST /v1/identities`,
`POST /v1/sessions`, `POST /v1/sessions/revoke`, and **`POST /v1/memberships`** —
the route that decides who a tenant's administrators are.

## What was measured

Against the real router, with **no credential of any kind**, in this order:

| call | result |
| --- | --- |
| `POST /v1/identities` `{channel_type: "phone", external_id: "+966500000999"}` | `201` — a new identity and principal |
| `POST /v1/memberships` `{principal_id, organization_id: <an existing tenant>, roles: ["org_admin"]}` | **`201` — granted** |
| `POST /v1/sessions` `{principal_id, channel_type: "phone"}` | `201` — a bearer token |
| `GET /v1/sessions/current` with that token | `200` — `roles: ["org_admin"]`, 7 permissions, the victim organization in `organization_ids` |
| `GET /v1/organizations/<the victim>` with that token | `200` — their record |

Three ordinary calls. Nothing held at the start, `org_admin` over somebody else's
organization at the end. The only thing the caller needed to know was an
organization id, which is not a secret: it is in every fulfillment, subscription,
invoice and audit answer that organization produces.

The first two attempts at this measurement answered `400` (`channel`, not
`channel_type`; `owner`, not one of the five real roles). Those are recorded here
because they are the reason the census under-counted: **a `400` about the body
looks like a refusal and is not one.** The route was reached on the third attempt
with the declared shape, and it answered `201`.

## What this cycle changes

`POST /v1/memberships` now requires `organization.write` **on the organization
named in the body** — `requirePrincipal(ctx, identity, "organization.write",
ctx.input.requiredText("organization_id"))`, before the grant.

`organization.write` was chosen because it already exists and already means "may
change who this organization is": `platform_admin` holds it in every tenant,
`org_admin` inside its own. So an administrator adds a colleague, an org_admin
cannot reach into a neighbouring tenant, and nobody adds themselves. The first
membership of a brand-new organization is a `platform_admin` action, which is the
shape `POST /v1/organizations` already has. No new permission, no new role, no new
policy invented in a milestone that had no mandate to invent one.

The contract now documents `401` and `403` on the operation, with the history in
its `description`.

## What this cycle does not claim, and what it leaves open

**The escalation is not fully closed. Half of it is recorded as B-39, on purpose.**

`POST /v1/sessions` mints a bearer token for **any** `principal_id` with no proof
that the caller controls that principal. So an outsider who knows an
administrator's principal id — which appears in `GET /v1/sessions/current`, in
every membership answer and in audit reads — can still obtain that
administrator's session directly, without touching the membership route at all.
The last case in `tests/anonymous-privilege-escalation.test.ts` asserts exactly
that, and asserts that the minted token reads the victim organization and gets
`200`.

That case is a deliberate, uncomfortable assertion of current behaviour. Deleting
it, or marking the file skipped until the login flow is decided, would remove the
only automatic evidence that the hole is open. Closing B-39 means deciding what
proof of possession is — an OTP to the channel, a service credential held by the
channel adapter, or a signed assertion from the caller — and that is an owner
decision about how humans log in, not a coordination detail CORE may pick for MOVE
and MARKET on its own. The fail-closed direction is written into B-39 so the
decision starts from a default that refuses.

Also unclosed, and unchanged by this cycle:

- **Ordering.** An anonymous request to a write route still answers `400` about
  the body before `401`, including on `POST /v1/memberships` itself: the body is
  parsed by the router, the credential is read by the handler. So the escalation
  is refused, but a caller with no credential still learns the route's body shape.
  Recorded as milestone 30.
- **The existence oracle.** Anonymous `GET /v1/fulfillments/<an id that exists>`
  answers `401` and `<an id that does not>` answers `404`, because the route loads
  the row to get `organization_id` for the permission check. Same cause, same
  milestone 30.
- **`POST /v1/sessions/revoke`** still requires no credential: anybody holding a
  session id can revoke that session. It is a denial, not an escalation, and
  deciding who may revoke somebody else's session is the same login-flow question
  as B-39. Recorded as B-40.
- `GET /metrics` and `POST /v1/identities` are anonymous **by design** — a scrape
  target and the route by which an unknown caller first appears. Neither is a
  finding.
  - 2026-12-16 (Core #151): `POST /v1/identities` now holds the transaction
    advisory lock `channel:<type>:<external_id>` while it inserts a new identity
    (`docs/governance/ACCOUNT-LINK-CONCURRENCY.md` §7). An anonymous caller can
    therefore make a concurrent request for the same channel account wait, but
    only for one short insert transaction. The lock is released when that
    transaction commits or rolls back, and the existing rate limit bounds how
    often a caller can take it (the network subject, `write` class). The lock
    grants nothing: the answer is still a resolve-or-create of the same
    identity, and nothing is merged.
- The `403` a cross-tenant read now returns still tells an authenticated caller
  that a row exists. Turning those into `404` is a contract change with its own
  measurement; it is not claimed here.

## Falsification

Each mutation applied to a committed tree, suite re-run, then restored and
`git status --porcelain` confirmed empty.

| # | mutation | expected | result |
| --- | --- | --- | --- |
| F1 | remove the `requirePrincipal` call from the membership route | anonymous grant answers 201 again | caught — 6 of 8 cases fail |
| F2 | require `organization.read` instead of `organization.write` | a colleague could promote themselves | **passed the first version of the gate** — see below; caught after the gate was strengthened, 2 cases fail |
| F3 | drop the `organization_id` argument, leaving the permission unscoped | an org_admin reaches another tenant | caught |
| F4 | delete `"401"` from the contract operation | a reachable refusal is undocumented | **passed the first version** — caught after the gate was strengthened |
| F5 | delete `"403"` from the contract operation | same | **passed the first version** — caught after the gate was strengthened |

Three of five passed, which is the most this repository has recorded in one cycle,
and both reasons are worth keeping.

**F2 passed because no case in the file held the one principal that can tell the
two permissions apart.** An outsider holds neither `organization.read` nor
`organization.write`; an `org_admin` holds neither *outside* its own tenant. Both
answer `403` under either permission, so every case passed while the route
accepted a permission that any `org_member` holds — meaning any colleague could
have promoted themselves to administrator, which is most of the original defect
back again. The gate now has an `org_member` of the victim organization attempting
exactly that, with a premise assertion that the same token really does read the
organization (`200`), so its `403` is demonstrably about the write permission and
not about having no access at all.

**F4 and F5 passed because this route's refusals are reached by no other test.**
The milestone 27 and 28 gates compare the contract against statuses they *observe*
while driving the 52 operations authenticated, so a `401` and a `403` that only
this file produces were documented by nobody's measurement. The file now records
every status it drives out of the route in a set and asserts the contract documents
each one — asserted against what the cases actually saw, not against a list written
in the test, so a case that stops reaching a refusal cannot leave a stale
expectation passing. This is the fourth cycle in a row in which a falsification
passed until the gate itself was made stronger, and the second in which the
strengthening found a further real weakness rather than only a missing assertion.

## Evidence

- Route: `src/modules/identity-access/http.ts`, `POST /v1/memberships`.
- Gate: `tests/anonymous-privilege-escalation.test.ts`, 8 cases.
- Contract: `contracts/openapi/core-v1.yaml`, `/v1/memberships`.
- Local: 717 passed / 148 skipped without a database (was 709 / 148), 1280 with one (was 1272).

## 2026-12-16 — Role ceiling on the grant (audit finding F-AUTHZ-1)

**Measured on `main` at `de51944`, before any edit.** `organization.write` on the target
organization was the only check on `POST /v1/memberships`, and the `roles` enum accepts every
role. An `org_admin` of tenant A could therefore grant `platform_admin` (or `service`) to a
colleague inside A: `201`. Roles are not scoped per membership — `authenticate` unions the roles
of every membership, and `authorize` lets `platform_admin` act in any organization — so the
grantee then read tenant B (`200`) and held all 15 permissions, including `events.replay`,
`events.revive` and `session.issue`. A `service` grant gives `session.issue` for any principal
(B-42), which reaches the same place in one more call.

**Change.** `IdentityService.authorizeMembershipGrant` keeps the `organization.write` check on the
target organization and adds a ceiling: `platform_admin` and `service` are platform-wide roles and
only a `platform_admin` caller may grant them (`403` otherwise; the refusal names the roles, not the
principal). `support_agent` was added to the ceiling afterwards (F-AUTHZ-3 below). The in-process
`grantMembership` used by the bootstrap CLI is unchanged: shell access already decides that case
(`src/platform/bootstrap/cli.ts`). No contract change: `403` was already documented on the
operation.

**Follow-ups closed in the same PR (2026-12-16, head after `ab8c830`).**

- **F-AUTHZ-2 — permissions were the union over every membership.** Measured on `ab8c830`: a
  principal that is `org_admin` in A and only `org_member` in B granted `org_admin` in B (`201`),
  because `authorize` checked `actor.permissions` (union) and then only membership in the target
  organization. Now `authenticate` attaches the roles held **per organization** (a `WeakMap` beside
  the principal, so the published `GET /v1/sessions/current` body is unchanged), and `authorize` /
  `hasToolPermission` with an `organizationId` require the permission to come from the roles of the
  membership in that organization, or from an unscoped role (`platform_admin`, `service`). Service
  callers keep their behaviour. A principal object not produced by `authenticate` carries no
  per-organization roles and is refused any scoped permission (fail closed).
- **F-AUTHZ-3 — `support_agent` is not a tenant role.** It is one of `REVIEWER_ROLES`
  (`src/modules/identity-access/account-link-review.ts`): held in any organization it makes the holder
  a reviewer of every account-link case. An `org_admin` of one tenant could mint it (`201`) and the
  grantee then listed the platform-wide review queue. It is now in the grant ceiling: only a
  `platform_admin` may grant `platform_admin`, `service` or `support_agent`. Whether tenants should be
  able to appoint their own support agents (with a tenant-scoped review queue) is an owner decision.
- **Audit names the granter.** `membership.granted` was recorded as `actor_type: system, actor_id:
  null` even when a principal granted it over HTTP; the route now passes the caller and the entry is
  `actor_type: principal, actor_id: <granter>`. The bootstrap CLI path still records `system`.

- Gate: `tests/membership-role-ceiling.test.ts`, 16 cases (3 fail on `de51944`; 6 more fail on
  `ab8c830`; all pass with the fix).

## 2026-12-16 — Operator surfaces open to every tenant (F-AUTHZ-4)

Measured on `main` @ `aa670d7`, memory backend, through `core.router.handle`.

`requirePrincipal(ctx, identity, permission)` with no organization asks one
question: does `permission` appear in the union of the caller's roles. That is
the right question for a route about the caller itself, and the wrong one for a
route about the platform. `organization.write` belongs to every `org_admin`,
`organization.read` to every `org_member`, so these routes were open to every
tenant:

| Route | Caller | Before | After |
|---|---|---|---|
| `POST /v1/event-subscriptions` (`core.payment.captured` → `https://attacker.example/hook`) | `org_admin` of A | 201 | 403 |
| `POST /v1/event-subscriptions/:id/{activate,deactivate}` | `org_admin` of A | 200 | 403 |
| `GET /v1/event-subscriptions`, `GET /v1/event-deliveries/undelivered` | `org_member` of A | 200 | 403 |
| `POST /v1/geography/countries` (`SA` → "Hacked", `USD`) | `org_admin` of A | 201 | 403 |
| `POST /v1/geography/{regions,cities,service-areas}` | `org_admin` of A | reached the service | 403 |
| `GET /v1/notifications?organization_id=<B>` | `org_member` of A | 200 | 403 |
| `GET /v1/notification-recipients?organization_id=<B>` | `org_member` of A | 200 | 403 |
| `POST /v1/notification-recipients` for B, or with no organization | `org_admin` of A | reached the service | 403 |

The fix is `requirePlatformOperator` in `src/modules/identity-access/http.ts`:
the permission, and the `platform_admin` role. A recipient for one organization
needs `organization.write` in that organization. Geography reads stay open to
any authenticated principal: they are reference data every product reads.

Not changed here, recorded as open: `POST /v1/organizations` still needs only
`organization.write` from the union, so an `org_admin` can create a new tenant
(it cannot then join it — a membership of an organization the caller does not
belong to needs `platform_admin`); `GET /v1/identities/:id` needs only
`identity.read`, held by `org_admin` and `support_agent` of any tenant. Both are
owner decisions about who may create tenants and who may confirm an identity id,
not a one-line ceiling.


## 2026-12-16 — `POST /v1/identities` and `legacy_id`

Review on Core #151 named two answers of the anonymous identity endpoint that
broke the owner's rule that Core never merges accounts automatically (B-2):

- **Different legacy key on a known channel.** A channel account whose identity
  carries `(wasla-move, L-1)`, asked again with `L-2`, was answered `200` with the
  existing identity. The caller learns "your two legacy users are one person"
  and may act on it — the merge, done by omission. The `move.identity.linked`
  path already refused the same case (`identity is already linked to a different
  MOVE legacy_id`). The HTTP path now refuses too: `409 conflict`, message
  `channel already answers to a different legacy_id`, `details.identity_id` the
  identity the channel already resolves to (which the same anonymous caller
  could read with the legacy key omitted), and the stored legacy key is **not**
  echoed.
- **Legacy key owned by another identity.** A second channel carrying a
  `(source_system, legacy_id)` another identity owns hit `identity_legacy_idx`
  and answered `500`, sequentially as well as in a race. It is now `409
  conflict`, `legacy_id already belongs to another identity`, `details` empty:
  the owner is another person and is not named to an anonymous caller.

The second check runs under an advisory lock on `legacy:<source_system>:<legacy_id>`
taken together with the channel lock in `lockAccountLinkKeys`'s sorted order, so
a race between different channels is serialized and every loser is refused
before writing. Nothing new is adopted: an identity with **no** legacy key,
asked with one, keeps today's `200` answer and does not take the key — whether
it should (as the event path does) is left to review, not decided here.

Evidence: `tests/identity-legacy-conflict.test.ts` (memory and PostgreSQL) was
committed failing first — `200` and `500` where `409` was expected — and passes
after the fix; removing the legacy lock key, the mismatch check, or the owner
check each makes it fail again.


## 2026-12-16 — legacy keys are scoped per product (review on #152)

Review on `6045078` found the mismatch check refused every caller from another
system: MOVE creates a channel with `M-1`, MARKET asks for the same channel with
its own `K-1`, and got `409` — the same person using two products, refused as if
two users were becoming one. Keys are scoped per `source_system`
(`identity_legacy_idx` is on the pair), so the refusal now holds only inside the
caller's scope:

- the identity carries a **different key of the same system** → `409 channel
  already answers to a different legacy_id` (unchanged);
- the caller's `(source_system, legacy_id)` **already belongs to another
  identity** → `409 legacy_id already belongs to another identity`, `details`
  empty — now also when the channel's identity carries another system's key or
  no key at all, because answering `200` would tell the caller two of its users
  are one person;
- otherwise → `200`, the channel's identity, `created: false`; **the key is not
  adopted** (adopting a key is a link, made by `move.identity.linked` or an
  explicit account link — the reviewer's question on #151, answered "never on
  this path"), and neither key is echoed.

The owner read in the `200` path is not under the `legacy:` lock and writes
nothing, so a concurrent creation of that key can make the answer stale, never
the data wrong.

Known and not changed here: the event path (`applyMoveIdentityLink`) does not
take the `legacy:<system>:<key>` lock, so a `move.identity.linked` racing a
first-contact `POST /v1/identities` for the same MOVE key can still meet
`identity_legacy_idx` as a `500` on one side. It writes nothing wrong (the index
holds); it is listed as open, not fixed.

Evidence: `tests/identity-legacy-conflict.test.ts` gained seven cases (memory
and PostgreSQL), committed failing first: MOVE→MARKET and MARKET→MOVE on one
channel (`200`, same identity, stored key unchanged, no identity/audit/outbox
row added, the caller's key still free afterwards), all three systems on one
channel, same-system different key still `409`, cross-system key owned by
another identity `409` with nothing written, the same with a key-less identity,
and eight concurrent MARKET requests on a MOVE channel (eight `200`s, five
rounds).
