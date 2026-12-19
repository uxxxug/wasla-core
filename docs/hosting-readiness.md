# CORE hosting readiness — independent server (2026-12-03)

Owner decision (ADR 0022): CORE is **not** deployed on MOVE's current server.
This document records what CORE needs to run, what was actually measured, what
blocks a deployment today, and a deployment plan whose every step has a check.
Nothing here is deployed; no server has been ordered.

## 1. Runtime requirements (read from the code, not assumed)

| Item | Requirement | Where it comes from |
|---|---|---|
| Runtime | Node.js ≥ 20 (`engines.node`) | `package.json` |
| Database | PostgreSQL; CI runs 17 (`postgres:17` pinned by digest), the suite also passes on 18 (measured 2026-12-08, §8) | `.github/workflows/ci.yml` |
| Schema | 23 migrations (through `0023_trust_network`), applied with `npm run db:up` (`scripts/db-migrate.mjs`) | `db/migrations/` |
| Process config | `PORT` (8080), `DATABASE_URL` (API and relay: `wasla_core_app`; migrations: `wasla_core_owner`; never the superuser — D-4b), `NODE_ENV`, `SAMPLE_INTERVAL_MS` (15000), `CORE_TRUSTED_PROXIES` (addresses or CIDR ranges; unset = no proxy trusted; **must be set behind any proxy**, see D-4a; F-RL-1) on the API; `OUTBOX_RELAY_INTERVAL_MS` (1000) on the relay | `src/server.ts`, `src/relay.ts` |
| Payments config | `WASLA_PAYMENTS_MODE` (unset/`disabled` by default; only `sandbox` is accepted) and per-book provider keys `WASLA_PAYMENTS_<BOOK>_<PROVIDER>_SECRET_KEY` / `…_WEBHOOK_SECRET`. `startHttp` parses them before listening: `production`/`live` modes or any `sk_live_` value refuse start-up; an unconfigured (book, provider) answers 503 `unavailable` while documents and reconciliation keep working. Production payments need owner approval and real provider contracts (ADR 0029) | `src/modules/payments/config.ts`, `src/platform/runtime/http.ts` |
| Network | `/ready` and `/metrics` must stay off the public internet (B-5); only the API routes are exposed | `src/app.ts` |
| Outbound | No channel adapter ships; notifications end `failed` with `channel_adapter_not_configured` until one is wired | `createCoreApp` |
| Operator CLIs | `bootstrap:credential`, `replay`, `revive` need `DATABASE_URL` | `src/platform/*/cli.ts` |

## 2. Blockers H-1…H-4 — closed in code, not deployed

These were the reasons a deployment would not have been a real one. The code
change closes them. No server has been ordered; D-1 onward is unchanged.

- **H-1 — closed.** `src/server.ts` and `src/relay.ts` open `postgresPersistence`
  from `DATABASE_URL`. `NODE_ENV=production` without that variable exits. Memory
  remains only for local runs and the dependency-free test pass.
- **H-2 — closed.** `pg` is a `dependency`. `npm ci --omit=dev` installs the
  driver. Modules still import only its types; the process entries construct
  the pool.
- **H-3 — closed.** `npm run build` emits `dist/` via `tsconfig.build.json`.
  `npm start` and `npm run start:relay` run the compiled entries. `Dockerfile`
  is a two-stage image whose runtime stage omits devDependencies.
- **H-4 — closed.** The outbox drain is `src/relay.ts` only. The API process
  listens and samples depth for `/metrics`; it does not call `drainOnce`.

The check named by D-0 is `tests/hosting-entry.test.ts`: production without a
database is refused, and with `DATABASE_URL` `/ready` reports
`"persistence":"postgres"`. D-0 itself stays open until that test is green on
the reviewed commit. Nothing here orders a machine.

### Connection loss inside a transaction (2026-12-13, PR #118 review)

`src/platform/runtime/persistence.ts` already keeps the process alive when an
*idle* pooled client loses its connection. The same loss on a *checked-out*
client — the database restarted, an administrator ran `pg_terminate_backend`,
or `idle_in_transaction_session_timeout` fired between two statements of a unit
of work — emitted an `error` event nothing listened to, and Node killed the
process (measured: uncaught `57P01` in `tests/account-link-race.test.ts`, holder
connection killed). `PgTransactionBoundary` and `ReadOnlyQueryable` now listen
for the whole checkout and release a broken client, or one whose `ROLLBACK`
failed, with the error, so the pool destroys it rather than lending out a
connection still inside a transaction (and still holding any
`pg_advisory_xact_lock`). The request answers `5xx`; the process and the pool stay
up.

## 3. Measured resource use (sandbox, 2 vCPU / 8 GB, PostgreSQL 17)

Reproduction: compile with `npx tsc --noEmit false --outDir <dir>`, start a
throwaway entry that wires `postgresPersistence` over `pg.Pool` (max 10) against
a fresh database migrated with `npm run db:up`, then load it with `ab`.

| Measure | Result |
|---|---|
| Full test suite against real Postgres | 1485 + 1 tests passed, 81 s |
| Schema size after 22 migrations | 33 tables, 9.9 MB |
| Idle RSS (Node, compiled, Postgres backend) | ≈ 60 MB |
| `/health`, 20 000 requests, 50 concurrent | 6431 req/s, p50 6 ms, p99 21 ms, 0 failed |
| `/ready` (one DB query each), 10 000 requests, 50 concurrent | 3228 req/s, p50 14 ms, p99 32 ms, 0 failed |
| Peak RSS under that load | ≈ 107 MB |

Limits of this measurement: probes only, not authenticated business routes; one
process; database on the same host. It bounds the process footprint, not
production throughput. A load test on business routes is step D-6 below.

## 4. Independent server specification

> **Hosting target (owner directive 2026-12-16 §5.7):** the approved end state is project-owned infrastructure
> and a project-owned local server. **Render is excluded from the target plan** (no connection, deployment,
> fix or migration on Render), and CORE and Tools are separate services in hosting and operation. The VM
> sizing in §4 still describes what CORE needs; the Hetzner Cloud price table in §5 is a dated
> 2026-12-02 estimate kept as a record, **not** an approved provider. Choosing and buying the server is an
> owner step (D-1); nothing has been ordered.

- **One VM, 2 vCPU / 4 GB RAM / ≥ 40 GB NVMe**, Ubuntu LTS, in the EU: CORE
  (~110 MB peak) and PostgreSQL with `shared_buffers` ≈ 1 GB fit with wide margin.
- PostgreSQL 16 or 17 on the same VM at first; a separate database host only
  when measured load says so.
- No public inbound ports except through a tunnel or reverse proxy that
  exposes the API and hides `/ready` and `/metrics` (B-5).
- Backups: nightly snapshot-consistent `pg_dump` streamed into age (no plaintext
  on disk), replicated write-once to a backup site and an alternate recovery
  site, plus a monthly restore drill — design, scripts and status in
  [`backup-dr.md`](backup-dr.md). The two remote sites do not exist yet (BLOCKED).
- Separate credentials from MOVE: its own SSH key, its own database role, its
  own service credentials issued with `bootstrap:credential`.
  Since 2026-12-19 (ADR 0037) the identity `bootstrap:credential` creates no
  longer records `source_system = 'bootstrap'`; it stores the retired constant
  `'wasla-core'` like every other identity. The CLI's arguments and output are
  unchanged. (`bootstrap:organization` still uses `source_system = 'bootstrap'`
  as its idempotency key; that is unchanged.)

## 5. Cost estimate (excluding VAT, checked 2026-12-02)

> Historical estimate for a rented cloud VM, kept as a record. Superseded as a target by §5.7 of the
> 2026-12-16 owner directive (project-owned local server); not a purchase recommendation.

Hetzner Cloud list prices as published by a price tracker reading hetzner.com
(<https://infrarabbit.com/prices/vps/hetzner>):

| Option | Size | Monthly |
|---|---|---|
| CPX22 (recommended start) | 2 vCPU / 4 GB / 80 GB | ≈ €16.99 |
| CPX32 (headroom) | 4 vCPU / 8 GB / 160 GB | ≈ €30.49 |
| Provider backups (optional) | +20 % of the server | ≈ €3.40 on CPX22 |

Hetzner changed prices several times in 2026; re-read the price page on the day
of ordering. Expected total with backups and an IPv4 address: about €21 a month.

## 6. Deployment plan — every step has a check

| Step | Action | Check that proves it |
|---|---|---|
| D-0 | H-1…H-4 code is in review | CI green on that commit; `tests/hosting-entry.test.ts` starts the API against Postgres and `/ready` reports `"persistence":"postgres"` |
| D-1 | Owner orders the VM and adds a fresh SSH key from their own device | Host-key fingerprint read by the owner matches the first connection |
| D-2 | Install Node 26+ (the image is `node:26-bookworm-slim`, pinned by digest since PR #167 — `scripts/check-image-pins.mjs`), PostgreSQL, create role and database | `psql -c 'select version()'` as the CORE role |
| D-3 | Deploy the built artefact, run `npm run db:up` | `npm run db:status` shows 23 applied, 0 pending |
| D-3b | `docker compose -f deploy/compose.yaml up -d` (bundle, 2026-12-04) | Same checks as the CI job `container`: `/ready` = postgres, relay logs four workers |
| D-4 | Start API and relay as services | `/ready` returns `ready` + `postgres` from inside the host; restart keeps data |
| D-4a | Set `CORE_TRUSTED_PROXIES` to the reverse proxy's address or range (owner value; nothing is set by default) | From outside, two clients at different addresses get separate `x-ratelimit-remaining` counts; with it unset behind the proxy they share one, and the credential ceiling becomes global (`docs/observability.md`, F-RL-1) |
| D-4b | Separate the runtime role from the owner (F-17d, 2026-12-16). Fresh compose host: automatic through `deploy/postgres/initdb/`. Existing host: as a superuser in the CORE database run `psql -v ON_ERROR_STOP=1 -f deploy/postgres/initdb/10-core-roles.sql`, then `ALTER ROLE wasla_core_owner LOGIN PASSWORD '…'` and `ALTER ROLE wasla_core_app LOGIN PASSWORD '…'`; point `migrate` at the owner and API/relay at the app | `select usename, usesuper from pg_stat_activity join pg_user using (usesysid) where application_name like 'wasla-core-%'` shows only `wasla_core_app` / `f`; as the app `set session_replication_role = replica` and `truncate audit_entry` are refused |
| D-4c | RLS batch 1 (migration 0035, 2026-12-18): the runtime role is NOBYPASSRLS. Fresh compose host: automatic (roles first, then `migrate`). Existing host: run `npm run db:up` as `wasla_core_owner` FIRST, then re-run `deploy/postgres/initdb/10-core-roles.sql` as a superuser. The other order leaves `wasla_core_app` facing policy-less tables and every request fails closed until the migration runs. Rollback: re-run the pre-0035 roles script (BYPASSRLS), then `npm run db:down` | `select rolbypassrls from pg_roles where rolname = 'wasla_core_app'` is `f`; `select relforcerowsecurity from pg_class where relname = 'idempotency_key'` is `t`; no table with `relrowsecurity` lacks a row in `pg_policy`; a retried `POST` with an `Idempotency-Key` still answers from its record · **The order is enforced, not only documented:** on a database migrated short of `0035_rls_principal_batch1`, `10-core-roles.sql` stops with an error before touching any role. An empty database passes. Measured in `tests/runtime-roles.test.ts`. |
| D-4d | Planned, not yet in code (ADR 0036, proposed): RLS contexts as separate roles. The first deployment after it lands needs two more credentials, `wasla_core_auth` (read-only, used only by `authenticate`) and `wasla_core_relay` (the relay). Each gets its own `DATABASE_URL` and password. `wasla_core_session_writer` (owner of the session-write functions) is NOLOGIN and needs no credential. Not an owner decision. **Order on an existing host (ADR 0036 §6):** run `deploy/postgres/initdb/15-core-session-functions.sql` as the superuser, then `npm run db:up`, then `10-core-roles.sql` again. A fresh compose host does this automatically (initdb `10`, `15`, then `migrate`). The batch-2 migration refuses to run without `15` | none until the code lands; then `pg_stat_activity` shows each process on its own role |
| D-5 | Expose the API only | From outside: API answers, `/ready` and `/metrics` do not |
| D-6 | Load test on authenticated routes | Recorded RSS, CPU and p99 against agreed ceilings |
| D-7 | Backup and isolated restore drill | Restored row counts match; timings recorded |
| D-8 | Issue MOVE's service credential; MOVE calls stay behind a flag | Contract tests in WASLA Move Pro (formerly Ceezr) pass against the deployed CORE |

Rollback at every step: stop the CORE services; MOVE does not depend on CORE
until D-8, and D-8 is flag-gated.

## 7. Bundle for the independent host (2026-12-04)

`deploy/compose.yaml` is the artefact D-2…D-7 deploy. Every step it performs is
executed on each push by the CI job `container`, on a throwaway runner:

| Check | How the job proves it |
|---|---|
| Image builds and migrates | `migrate` exits 0 after `0023_trust_network` |
| Both processes on Postgres | `/ready` reports `postgres`; relay logs the four workers |
| TLS edge, probes hidden (B-5) | `https://localhost/health` 200, `/ready` and `/metrics` 404 through Caddy, reached on port 443 through a loopback address the job owns (`CORE_HTTPS_BIND`) so a shared runner host cannot collide with it |
| Restart keeps data | identity written, API+relay+Postgres restarted, same call answers `created:false` |
| Backup and restore | `deploy/backup/backup.sh` (encryption mandatory: refuses without an age recipient), the artefact is not a plaintext `PGDMP`, `deploy/restore-drill.sh` decrypts and restores into a scratch database, per-table counts and checksums equal the manifest |
| Observability | profile `observability`: Prometheus scrapes the API and sees the backup it just took (`wasla_backup_last_success_timestamp_seconds`), 13 alert rules loaded, Alertmanager attached |
| Runtime is not the superuser (F-17d) | `pg_stat_activity` shows the API and relay as `wasla_core_app`, not superuser; `audit_entry` owned by `wasla_core_owner`; the app is refused `session_replication_role`, `DISABLE`/`DROP TRIGGER`, `TRUNCATE`; the owner is refused `session_replication_role` |
| First tenant and MARKET credential | `organization-main.js` then `bootstrap/main.js --service-name wasla-market` |

What it does not prove: anything about the real VM (D-1 is the owner's order),
DNS for the real domain, the offsite copy of the backup, or load on business
routes (D-6).

2026-12-12: `deploy/backup.sh` moved to `deploy/backup/backup.sh` and gained
mandatory encryption, a read-only backup role (`deploy/postgres/roles.sql`),
write-once replication and verified restore. The separate CI job `backup-dr`
runs the multi-site drill (`deploy/backup/dr-drill.sh`) and `integration-stack`
boots CORE with Trust and Tools (`docs/integration-matrix.md` §3).

2026-12-17: `integration-stack` starts Tools with `WASLA_EVIDENCE_STORE=off` and checks that
Tools reports the opt-out. Tools #33 made production refuse to start without its evidence store
(a WASLA host directory plus an S3 Object Lock WORM bucket), and CI has no WORM bucket. This is a
CI posture only. A hosted Tools must not use the opt-out; the WORM provider, location and
retention are owner decisions (not taken here).

2026-12-13: the drill's tampered-ciphertext control now flips every bit of
byte 200 and asserts that the byte changed. It used to write a fixed `X`,
which did nothing whenever the random ciphertext already held 0x58 (1 run in
256), so the restore correctly succeeded and the drill failed spuriously
(main CI run 49051182660 on `4ee1e01`).

## 8. Measured deployment state (2026-12-08, `main` = `f9209dd`)

Read, not assumed. **CORE is not deployed anywhere.** Status vocabulary: the
code is Implemented, Tested and Merged; it is **not Deployed**, so nothing past
that (Production-Verified, Production Ready) can be claimed.

| Question | Measured answer | How |
|---|---|---|
| GitHub environments | none (`total_count: 0`) | `GET /repos/uxxxug/wasla-core/environments` |
| GitHub deployments | none (`[]`) | `GET /repos/uxxxug/wasla-core/deployments` |
| A workflow that deploys | none — `ci.yml`, `doc-gate.yml`, `doc-gate-integrity.yml` only; the `container` job runs the bundle on a throwaway runner and tears it down | `.github/workflows/` |
| A server for CORE | none ordered; D-1 is still the owner's step | §6 |
| Tests on this commit | suite pass 971 passed / 179 skipped, cluster pass 1 skipped (no database); 1622 + 1 passed, 0 skipped (PostgreSQL 18 locally, 17 in CI run `47969591228`) | `npm test` |
| Schema | 23 migrations applied; newest rolled back and re-applied cleanly; 38 tables, all with RLS enabled and no policies (deny-by-default for any non-owner role) | `db-migrate.mjs`, `pg_class`, `pg_policies` |

Two facts that bear on the first real deployment and are recorded here so they
are not discovered on the VM:

- **Runtime is Node 26** (2026-12-10, Dependabot #72 plus the alignment commit on
  its branch). Node 20 reached end of life on 2026-04-30. The image
  (`Dockerfile`), the three CI jobs (`ci.yml`) and `engines` (`>=26`) now agree.
  Verified on Node 26.15.0 before merge: typecheck and build clean; without a
  database 987 passed / 179 skipped and 0/1; with PostgreSQL 18 1638/1638 and
  1/1, nothing skipped; MARKET core-e2e against this CORE 16/16 and 6/6. Node 25+
  no longer bundles corepack, so the consumer job installs `pnpm@9.15.9` from npm.
  Still on Node 20: the two hash-pinned gate workflows (`doc-gate.yml`,
  `doc-gate-integrity.yml`). They only run the gate scripts, not CORE, and moving
  them changes their pinned fingerprints, so they follow the two-step pin process
  in a separate PR.
- **Tenant isolation is enforced in the application, not by RLS.** Every table
  has RLS enabled with zero policies, and CORE connects as the owning role, so
  RLS blocks only other roles. That is the deny-by-default posture recorded
  in `ROADMAP.md` (milestone 8), not a regression, but it means a query that forgets `organization_id` is not stopped by
  the database.


## بذرُ الجغرافيا السعوديّة على المضيف

أوّلُ ما يحتاجُه مضيفٌ بعد `db:up` هو المناطقُ الإدارية، لأنّ كلَّ مدينةٍ ومنطقةِ خدمةٍ تعلّقُ بها.
الأمرُ واحدٌ وآمنُ التكرار، ولا يكتبُ فوقَ قيمةٍ مخزَّنة (ADR 0032):

```bash
DATABASE_URL=… npm run geography:seed                       # يبني ثمّ يشغّلُ dist/modules/geography/seed-main.js
DATABASE_URL=… npm run geography:seed -- --dry-run          # التقريرُ فقط، لا يكتبُ صفّاً
DATABASE_URL=… npm run geography:seed -- --dataset f.json   # بياناتٌ مرخَّصة بصيغة wasla.geography.dataset.v1
```

يطبعُ سطرَ JSON واحداً فيه `provenance` و`outcome` (`applied`/`unchanged`/`refused`) والبصمةُ وقوائمُ
`created` و`filled` و`drift` و`absent_from_source`. رموزُ الخروج: `0` طُبِّقَ أو بلا تغيير، `3` **مرفوضٌ لانحراف**
— قيمةٌ مخزَّنةٌ تخالفُ المصدر، فلا يُكتَبُ شيءٌ ويُسجَّلُ الرفضُ في `geography_import` — و`2` خطأُ استخدام
(بلا `DATABASE_URL`، أو بياناتٌ معلَّمةٌ `test_only`، أو وسيطٌ مجهول، أو ملفٌّ ليس JSON)، و`1` فشلٌ — ومنه بياناتٌ تُخالفُ الصيغة، تُرفَضُ قبلَ أيِّ كتابة.
على المشغّلِ أن يعامل `3` كإنذارٍ يحتاجُ قرارَ مالك لا كإعادةِ محاولة. التفاصيلُ وما لا تحملُه اللقطةُ
في [`geography-registry.md`](geography-registry.md).

2026-12-14: `integration-stack` now reaches Core's `POST /v1/tools/access/check`
from Tools. The stack's person holds no role, so `deploy/stack/contract-checks.mjs`
expects the fail-closed refusal `403 CORE_PERMISSION_MISSING` for `tools.execute`.
Before this, the route didn't exist on Core main, Tools got `503
IDENTITY_UNAVAILABLE`, and the check failed on every Core PR. No hosting setting
or secret changes.


## Image pins (PR #167, 2026-12-17)

Every `FROM` in `Dockerfile` and every `image:` in `deploy/compose.yaml` is pinned `tag@sha256:<digest>`; `scripts/check-image-pins.mjs` (CI `verify`, 10-case self-test) fails on any unpinned reference. Pinned: `node:26-bookworm-slim@sha256:4a580776…ba2f` (×2), `postgres:17@sha256:97fb5337…f1a9` (×2), `caddy:2@sha256:ba5419d5…4ab7`. To move a pin: resolve the new digest from the registry, change tag and digest together, run `node scripts/check-image-pins.mjs`.
