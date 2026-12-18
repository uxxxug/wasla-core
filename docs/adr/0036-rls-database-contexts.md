# ADR 0036 — RLS contexts are database roles, not settings

**Status:** proposed. It becomes accepted only when the reviewer approves this PR on its current head (round 10: the earlier `accepted` line was written before a valid approval). Round 7 required "ADR first, no code before it is approved". The code lands in later PRs, each reviewed on its own.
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
4. **`wasla_core_auth` is read-only.**
   - It gets `GRANT SELECT` and a `FOR SELECT TO wasla_core_auth` policy on the four tables
     `authenticate` reads: `session`, `membership`, `identity` and `principal`.
   - It gets nothing else: no INSERT, UPDATE or DELETE.
   - `authenticate` writes nothing. Its path, `service.ts:812-839`, holds only reads: `getSessionByTokenHash`,
     `getPrincipal`, `getIdentity` and `listMemberships`.
5. **Batch 2 is `session`.** It gets FORCE RLS. Every access to `session` on main `4ee7105e` follows.

   | Access | Where | From | Whose row |
   |---|---|---|---|
   | insert | `pg-repository.ts:647` | `service.ts:734` (issue) | always another principal's |
   | update (`token_hash`, `expires_at`, `revoked_at`) | `pg-repository.ts:680` | `service.ts:793` (revoke) | own, or another's with `identity.write` |
   | select by id | `pg-repository.ts:671` | `service.ts:775` (`revokeSessionAs`) and `:785` (`revokeSession`) | own, or another's with `identity.write` |
   | select by token hash | `pg-repository.ts:662` | `service.ts:814` (`authenticate`) | not yet known |

   No code path deletes from `session`. Its only foreign key, `session_principal_id_fkey`, is
   `NO_ACTION` (`src/platform/persistence/delete-actions.ts:147`).

   The two reads by id are cross-principal for an `identity.write` holder. With an own-rows SELECT policy
   they would answer 404, and revocation across principals would stop working (round-10 blocker 2).
   Therefore:
   - **`wasla_core_app`: SELECT of its own rows only.**
     `FOR SELECT TO wasla_core_app USING (principal_id = current_setting('wasla.principal', true))`.
     INSERT, UPDATE and DELETE are revoked from it.
   - **Every cross-principal read and every write goes through the functions in 6.**
     - `revokeSessionAs` and `revokeSession` stop reading the row themselves. `revoke_session` locates
       the row and answers `revoked`, `already_revoked` or `not_found`.
     - The TypeScript pre-check that needs `identity.write` for another principal's session no longer
       reads that row. It keeps its current rule: if the row is not the caller's own, require
       `identity.write`. "Not own" now means "not visible under the own-rows policy".
   - **`wasla_core_auth`:** `FOR SELECT TO wasla_core_auth USING (true)`. It reads by `token_hash`.
   - **DELETE:** no role has a DELETE policy or a DELETE grant. A delete is refused for every runtime
     role.
   - **`updateSession` is replaced.** `revoke_session` sets `revoked_at` only, so the column grant
     `UPDATE (revoked_at)` is enough. The three-column update in `pg-repository.ts:680` is removed with
     it, so nothing in the code writes `token_hash` or `expires_at` after insert (round-10 non-blocking
     note).
   - The transitional policy on `session` is dropped.
6. **Cross-principal session access goes through `SECURITY DEFINER` functions.** They are owned by a
   dedicated NOLOGIN role.
   - **The owner role.** `wasla_core_session_writer`: NOLOGIN, no password, no pool, NOSUPERUSER
     NOBYPASSRLS. It cannot be `wasla_core_owner`. Under FORCE RLS the owner is bound by the policies,
     and a write policy for it would also open writes to `migrate` (round 8).
   - **What the owner role may see (round-10 blocker 1).** Today the transitional policy
     `USING (current_user = 'wasla_core_app')` (`0035_rls_principal_batch1.sql:77-78`) hides every row
     of `membership`, `principal` and `identity` from any other role, including a function's owner. The
     writer therefore gets its own read policies, of the same shape as `wasla_core_auth` in 4:
     `FOR SELECT TO wasla_core_session_writer USING (true)` on `session`, `membership`, `principal` and
     `identity`.
     - These are read policies for a NOLOGIN role that only the functions run as.
     - They are not the app role's `membership` policy that 7 defers to B-42. The app's access to
       `membership` stays transitional.
     - The writer gets two policies on `session`: one for INSERT, and the column grant
       `UPDATE (revoked_at)` with a `FOR UPDATE` policy.
   - **The B-42a ceiling fails closed by construction.** The function first requires the issuer to hold
     `session.issue` in a visible membership. That check is positive: an empty or invisible membership
     list refuses. The same `USING (true)` policy governs the issuer's rows and the target's rows, so
     issuer rows that can be seen prove that the target's rows can be seen too. The target principal
     must also be visible, or the function raises `not found`. A migration test drops the writer's
     `membership` policy and asserts that issuance is refused, not allowed.
   - **The functions:**

     | Function | Purpose | Granted to |
     |---|---|---|
     | `issue_session(issuer_token, principal_id, channel_type, …)` | create a session | `wasla_core_app` |
     | `revoke_session(actor_token, session_id)` | revoke a session | `wasla_core_app` |
     | `bootstrap_issue_session(principal_id, channel_type, …)` | issue with no issuer (see below) | `wasla_core_owner` only |

   - **Who makes the writer the owner (round-11 blocker 4).** The migrate job connects as
     `wasla_core_owner` (`deploy/compose.yaml:66`). That role is `NOSUPERUSER NOCREATEDB NOCREATEROLE`
     (`deploy/postgres/initdb/10-core-roles.sql:78`), and `:88` revokes `CREATE` on `public` from PUBLIC.
     `ALTER FUNCTION ... OWNER TO` requires the caller to be able to `SET ROLE` to the new owner, and that
     role to have `CREATE` on the schema, unless the caller is a superuser. Decision:
     - The batch-2 migration creates the three functions as `wasla_core_owner`, which owns them at that point.
     - `10-core-roles.sql` runs as the superuser after the migration (the D-4c order already in force).
       It moves exactly these three signatures to `wasla_core_session_writer`.
     - **No role is granted membership in `wasla_core_session_writer`:** no `GRANT ... TO`, with or without `SET`/`INHERIT`.
       `wasla_core_session_writer` gets no `CREATE` on any schema.
       - Rejected: `GRANT wasla_core_session_writer TO wasla_core_owner WITH INHERIT FALSE, SET TRUE`
         plus `GRANT CREATE ON SCHEMA public TO wasla_core_session_writer`. It would let the owner become the writer, and
         give the writer a right to create objects that the functions never need.
     - Measured on PostgreSQL 18.7, on a throwaway database with the same attributes:
       - The owner role's `ALTER FUNCTION f() OWNER TO writer` fails with `must be able to SET ROLE "writer"`.
       - The superuser's succeeds, while `has_schema_privilege(writer,'public','CREATE')` is false.
       - A login member of the app role gets `permission denied to set role` for `SET ROLE writer`.
       - A login member of the owner role gets the same.
       - The schema owner can `DROP` the writer-owned function but not `CREATE OR REPLACE` it (`must be owner`).
     - **Consequence for later migrations:** a migration can't edit these functions in place. A change is a
       drop and recreate as the owner, followed by the superuser step. Until that step runs, a function owned
       by `wasla_core_owner` has no policy on the FORCE tables and refuses every write, so the failure is closed.
       `10-core-roles.sql` ends with an assertion: if any of the three signatures exists and is not owned by
       `wasla_core_session_writer`, it raises.
     - **Tests in the code PR:**
       - `pg_auth_members` has no row with `roleid = wasla_core_session_writer`;
       - `SET ROLE wasla_core_session_writer` fails from a login of every runtime role (`wasla_core_app`,
         `wasla_core_auth`, `wasla_core_relay`, `wasla_core_owner`, `wasla_backup`);
       - `has_schema_privilege('wasla_core_session_writer', 'public', 'CREATE')` is false;
       - the writer owns exactly the three signatures and nothing else.
   - **Conditions on each function:**
     1. `SET search_path = pg_catalog, public`.
     2. `REVOKE EXECUTE ... FROM PUBLIC`, then `GRANT EXECUTE` only as in the table above.
     3. **The actor is proven by a credential, not by a setting (round-10 blocker 3).** `wasla.principal`
        is a setting that `wasla_core_app` itself controls. The ADR's Context already says such a setting
        protects nothing against code holding that role. So the functions do not trust it.
        - `issue_session` and `revoke_session` take the caller's raw bearer token.
        - They compute `encode(sha256(convert_to(token, 'UTF8')), 'hex')`. This is the same hash as
          `hashToken` in `src/platform/ids.ts:15`.
        - They find the session by that hash inside the function, and require it to be active (not
          revoked, not expired). The principal on that row is the actor.
        - A compromised holder of `wasla_core_app` can read `token_hash` values (its own-rows policy
          follows a setting it controls). It cannot turn a hash back into a token. So it can issue or
          revoke only as a principal whose live token it actually holds.
        - If `wasla.principal` is set, it must equal the token's principal, or the function raises.
     4. The authorization is re-checked in SQL from the actor's memberships:
        - `session.issue` to issue;
        - the B-42a ceiling, as in `service.ts:704-712`;
        - `identity.write` to revoke another principal's session (`service.ts:776-777`). Revoking one's
          own session is always allowed.
        - **The order in `revoke_session` matches `service.ts:775-779` (round-11 note).** The lookup is
          first restricted to the actor's own sessions. If none matches, the actor must hold `identity.write`
          before the function looks further, and only then can it answer `not_found`. Without that right
          the answer is `forbidden`, never `not_found`. So a caller without `identity.write` cannot learn
          whether another principal's session id exists.

        The role-to-permission mapping that SQL needs (`platform_admin` and `service` hold
        `session.issue`, `src/modules/identity-access/domain.ts:176`) is copied, so it is covered by the
        parity test.
     5. The TypeScript checks stay. A parity test runs one matrix of cases through `IdentityService` and
        through the functions directly. It asserts that both refuse exactly the same cases.
   - **What this protects, stated plainly.** With 3, the functions protect against logic errors in
     TypeScript, and against code that holds `wasla_core_app` but not a privileged live token. They do
     not protect against code that can see live bearer tokens in transit, because a compromised API
     process sees the tokens of the requests it serves. That limit is accepted here, not hidden. The
     round-8 wording "the functions protect against compromised app code" is withdrawn.
   - **Bootstrap.** `npm run bootstrap:credential` (`src/platform/bootstrap/credential.ts:95`) issues
     the first credential with no issuer, as `system`. It cannot present a token.
     - It calls `bootstrap_issue_session`, which is granted to `wasla_core_owner` only.
     - This adds no power: the owner can already `ALTER TABLE session NO FORCE ROW LEVEL SECURITY`.
     - Which role the bootstrap CLI connects as today is UNVERIFIED. The code PR measures it.
   - **B-42.** The functions encode today's rule, which is that `session.issue` is unscoped. If the owner
     narrows it in B-42, the TypeScript check and the SQL check change together, and the parity test
     enforces that. The design does not wait for B-42, but the narrowing does. The reviewer (round 11)
     confirmed that B-42 is not a precondition for the code, under the three conditions listed in "Not decided here".
   - **Rejected:** (a) a narrow login role, which is a new credential with the same power, and (c)
     closing reads only, which leaves writes transitional.
7. **`membership` stays transitional** until B-42 (who may issue sessions and
   memberships for whom) is decided by the owner. No policy is designed for it
   before that.
8. **`trust_relationship` is a later batch.** It will have a two-party policy (owner
   or counterpart). Open item: it is keyed on identities, so the policy needs a
   defined mapping from `wasla.principal` to `owner_identity_id` (through
   `principal.identity_id`). How that mapping is set per transaction, and who may
   set it, must be settled first.
9. **How `10-core-roles.sql` creates the new roles:**
   - The same `DO $roles$` block creates them (`wasla_core_auth`, `wasla_core_relay`,
     `wasla_core_session_writer`), `NOLOGIN` and idempotent. `wasla_core_session_writer` never gets a
     password.
   - The same `ALTER ROLE … NOBYPASSRLS` line covers them.
   - The grants follow 4 and the relay's needs. The relay's grants are listed in the
     migration that introduces it, and no default privileges are given to the new
     roles.
   - `20-core-role-passwords.sh` sets passwords for `wasla_core_auth` and `wasla_core_relay` from the
     environment, and only when the variable is present.
   - **The `$ownership$` loop (`10-core-roles.sql:106-116`) excludes the three session functions
     (round-11 blocker 5).** Today the loop gives every non-extension function in `public` to
     `wasla_core_owner`. The file is re-run, so without an exclusion a re-run would silently move
     `issue_session`, `revoke_session` and `bootstrap_issue_session` back to the owner.
     - The function loop gets `AND p.oid::regprocedure::text NOT IN (<the three signatures>)`.
     - A separate block after the loop gives those three to `wasla_core_session_writer`, then runs the assertion above.
     - The list of signatures lives in one place in the file. A test runs the whole file twice against a migrated database. After each run it asserts:
       - the writer owns the three functions;
       - no other object is owned by the writer;
       - the transitional count is unchanged.
   - **Logging of the token parameter.** `log_parameter_max_length` and `log_parameter_max_length_on_error`
     are superuser-only settings. Measured: `ALTER ROLE ... SET` as `wasla_core_owner` fails with
     `permission denied`. So they are set in `10-core-roles.sql`, not in a migration:
     `ALTER ROLE wasla_core_app SET log_parameter_max_length = 0` and
     `ALTER ROLE wasla_core_app SET log_parameter_max_length_on_error = 0`, both explicit. A test reads
     `pg_db_role_setting` for both values.
   - The `$order$` guard is extended to the batch-2 migration. A database migrated
     short of it stops the file before any role is touched, exactly as for 0035.
10. **Expected transitional count after each batch.**
    - 47 after batch 1, and 46 after `session`.
    - `principal` and `identity` keep their transitional policy for `wasla_core_app`. Adding a
      `FOR SELECT TO wasla_core_auth` policy on them, or on `membership`, adds a policy under another name.
      It does not change the count of `wasla_core_app_transitional`.
    - Each later batch states its number in the same PR, and `tests/rls-principal-batch1.test.ts` (or its
      successor) pins it with `toBe(n)`.

## Consequences

- **Hosting.** Two new credentials on the host, `wasla_core_auth` and
  `wasla_core_relay`. `wasla_core_session_writer` is NOLOGIN and needs none.
- **The API passes the caller's bearer token to the two session functions.** The token is
  already in memory for the request. It is passed as a bound parameter and never logged. A test
  asserts that no log line contains it. Recorded in `docs/hosting-readiness.md`. This is not an owner decision,
  but it changes what is prepared on the first deployment.
- `authenticate` no longer shares a pool with request handling. A bug in a handler
  cannot read sessions by token.
- More pools mean more connections. Sizes are chosen per pool when the code lands.

## Not decided here

- B-42 (owner). Reviewer, round 11: it need not be decided before the code, on three conditions:
  - no policy for `wasla_core_app` is added on `membership`;
  - the SQL check encodes today's rule unchanged;
  - the parity test binds the TypeScript and SQL layers.

  The narrowing itself is the owner's decision.
- Which role the bootstrap CLI connects as today (UNVERIFIED, §6).
- The principal-to-identity mapping for `trust_relationship`.
- The relay's exact grants.
