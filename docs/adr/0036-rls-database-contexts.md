# ADR 0036 — RLS contexts are database roles, not settings

**Status:** proposed. Reviewer direction from round 7 (2026-12-18): "ADR first, no code before it is approved". No migration, role or pool change lands until it is.
**Date:** 2026-12-18
**Deciders:** identity-access, platform
**Touches:** migration 0035 (RLS batch 1), `deploy/postgres/initdb/10-core-roles.sql`, `deploy/postgres/roles.sql`, `src/platform/runtime/persistence.ts`, `src/platform/persistence/postgres.ts` (`PRINCIPAL_SETTING`), `docs/hosting-readiness.md` D-4b/D-4c

## Context

RLS batch 1 (0035, #171) gave `idempotency_key` an owner-only policy keyed on
`current_setting('wasla.principal', true)`. Every other table with RLS has the
transitional policy `wasla_core_app_transitional`. There are exactly 47 of these
(`tests/rls-principal-batch1.test.ts`).

No second table can be closed the same way. Each table keyed on a principal is read
either before a principal is known, or for a principal other than the caller.
Measured on main `922108e3`:

| Table | Read or written outside "the caller's own rows" | Evidence |
|---|---|---|
| `session` | looked up by token before the principal is known | `src/modules/identity-access/pg-repository.ts:662` (`where token_hash = $1`), called from `authenticate` at `service.ts:814` |
| `session` | an issuer inserts a session for another principal | `service.ts:734` (`insertSession`), after the issuer check at `:710` |
| `session` | an `identity.write` holder revokes another principal's session | `service.ts:775-777`, then `updateSession` at `:793` |
| `membership` | read inside `authenticate`, and by an issuer for another principal | `service.ts:823`, `:710` |
| `trust_relationship` | the counterpart's row is read | `src/modules/trust/service.ts:184`, `:394`, `:510`, `:700`, `:828-829`. Keyed on `owner_identity_id` (an identity, not a principal). |
| `notification` | the relay reads across recipients | excluded from batch 2 by the reviewer, round 6 |

A setting cannot draw these boundaries. Any code that holds `wasla_core_app` can
run `select set_config('wasla.context','auth', true)`, so a context carried in a
setting protects nothing. A role is bounded by its credentials.

## Decision

1. **A context is a separate database role.** Each role has its own password, its
   own `DATABASE_URL` and its own `pg.Pool`. All are `NOSUPERUSER NOBYPASSRLS` and
   own nothing.
2. **The contexts:**

   | Context | Role | Who connects | Exists today |
   |---|---|---|---|
   | principal | `wasla_core_app` | API request handling, with `wasla.principal` set per transaction | yes |
   | auth | `wasla_core_auth` (new) | the `authenticate` path of the API only | no |
   | relay | `wasla_core_relay` (new) | `src/relay.ts` only | no (the relay uses `wasla_core_app` today) |
   | migrate | `wasla_core_owner` | the one-shot `migrate` job | yes |
   | backup | `wasla_backup` | the backup job; read-only, `BYPASSRLS` by design (`deploy/postgres/roles.sql:10-20`) | yes |

3. **Which pool uses which role.** `openPersistence` (`src/platform/runtime/persistence.ts`)
   opens one pool per role it needs:
   - The API opens `principal` and `auth` pools.
   - The relay opens a `relay` pool.
   - `migrate` uses the owner.
   - The repository methods that `authenticate` calls take the auth pool explicitly.
   - No other code path receives it. A test asserts this by listing the call sites.
4. **`wasla_core_auth` is read-only.** It gets `GRANT SELECT` and a `FOR SELECT TO
   wasla_core_auth` policy on the four tables `authenticate` reads, and nothing
   else: `session`, `membership`, `identity` and `principal`. It gets no INSERT,
   UPDATE or DELETE.
5. **Batch 2 is `session`.** It gets FORCE RLS and these policies:
   - `wasla_core_app`: `USING (principal_id = current_setting('wasla.principal', true))`
     for SELECT and UPDATE, and `WITH CHECK` the same.
   - `wasla_core_auth`: `FOR SELECT USING (true)`. It reads by `token_hash` only.
   - The transitional policy on `session` is dropped. The expected count becomes 46.
6. **Open item for the reviewer: the two cross-principal writes to `session`.**
   Issuing a session for another principal (`service.ts:734`) and revoking another
   principal's session (`:793`) both run as `wasla_core_app` under the issuer's
   principal. The policy in 5 would refuse both. Options:
   - (a) Run both writes through a fourth, narrow role, `wasla_core_session_admin`.
     It would get INSERT on `session`, plus UPDATE of `revoked_at` only.
   - (b) Run both writes in a `SECURITY DEFINER` function owned by
     `wasla_core_owner`. The function would re-check the issuer's role, the B-42a
     ceiling and `identity.write`.
   - (c) Keep `session` transitional for writes only, and close reads now.

   The ADR recommends (b). Its authorization stays one reviewed SQL function, and no
   new credential exists. It is still not decided here.
7. **`membership` stays transitional** until B-42 (who may issue sessions and
   memberships for whom) is decided by the owner. No policy is designed for it
   before that.
8. **`trust_relationship` is a later batch.** It will have a two-party policy (owner
   or counterpart). Open item: it is keyed on identities, so the policy needs a
   defined mapping from `wasla.principal` to `owner_identity_id` (through
   `principal.identity_id`). How that mapping is set per transaction, and who may
   set it, must be settled first.
9. **How `10-core-roles.sql` creates the new roles:**
   - The same `DO $roles$` block creates them, `NOLOGIN` and idempotent.
   - The same `ALTER ROLE … NOBYPASSRLS` line covers them.
   - The grants follow 4 and the relay's needs. The relay's grants are listed in the
     migration that introduces it, and no default privileges are given to the new
     roles.
   - `20-core-role-passwords.sh` sets their passwords from the environment, and only
     when the variable is present.
   - The `$order$` guard is extended to the batch-2 migration. A database migrated
     short of it stops the file before any role is touched, exactly as for 0035.
10. **Expected transitional count after each batch.** 47 after batch 1, and 46 after
    `session`. Each later batch states its number in the same PR, and
    `tests/rls-principal-batch1.test.ts` (or its successor) pins it with `toBe(n)`.

## Consequences

- **Hosting.** Two new credentials on the host, `wasla_core_auth` and
  `wasla_core_relay`. A third, `wasla_core_session_admin`, is added only if 6(a) is
  chosen. Recorded in `docs/hosting-readiness.md`. This is not an owner decision,
  but it changes what is prepared on the first deployment.
- `authenticate` no longer shares a pool with request handling. A bug in a handler
  cannot read sessions by token.
- More pools mean more connections. Sizes are chosen per pool when the code lands.

## Not decided here

- B-42 (owner).
- The choice in 6, which is for the reviewer.
- The principal-to-identity mapping for `trust_relationship`.
- The relay's exact grants.
