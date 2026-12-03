# CORE hosting readiness — independent server (2026-12-03)

Owner decision (ADR 0022): CORE is **not** deployed on MOVE's current server.
This document records what CORE needs to run, what was actually measured, what
blocks a deployment today, and a deployment plan whose every step has a check.
Nothing here is deployed; no server has been ordered.

## 1. Runtime requirements (read from the code, not assumed)

| Item | Requirement | Where it comes from |
|---|---|---|
| Runtime | Node.js ≥ 20 (`engines.node`) | `package.json` |
| Database | PostgreSQL; CI runs 16, the suite also passes on 17 (measured below) | `.github/workflows/ci.yml` |
| Schema | 22 migrations, applied with `npm run db:up` (`scripts/db-migrate.mjs`) | `db/migrations/` |
| Process config | `PORT` (8080), `OUTBOX_RELAY_INTERVAL_MS` (1000), `SAMPLE_INTERVAL_MS` (15000) | `src/server.ts` |
| Network | `/ready` and `/metrics` must stay off the public internet (B-5); only the API routes are exposed | `src/app.ts` |
| Outbound | No channel adapter ships; notifications end `failed` with `channel_adapter_not_configured` until one is wired | `createCoreApp` |
| Operator CLIs | `bootstrap:credential`, `replay`, `revive` need `DATABASE_URL` | `src/platform/*/cli.ts` |

## 2. Blockers found — a deployment today would not be a real one

- **H-1 — the entry point is in-memory.** `src/server.ts` calls `createCoreApp()`
  with no persistence, so it falls back to `memoryPersistence`; every restart
  loses all state. A production entry must build a `pg.Pool` and pass
  `postgresPersistence(pool, systemClock)` (the CLIs already do this).
- **H-2 — `pg` is a devDependency.** A production install (`npm ci --omit=dev`)
  would not contain the driver.
- **H-3 — no build or start artefact.** There is no `build`/`start` script, no
  compiled output and no container image. `tsc` emits cleanly to an out dir
  (verified), so the gap is packaging, not code.
- **H-4 — the outbox relay runs in the HTTP process.** `server.ts` itself says
  production runs it as a separate process; there is no entry for that yet.

H-1 to H-4 are code work in this repository, to be done in reviewable PRs before
any server is ordered. They do not block contract or integration work.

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

- **One VM, 2 vCPU / 4 GB RAM / ≥ 40 GB NVMe**, Ubuntu LTS, in the EU: CORE
  (~110 MB peak) and PostgreSQL with `shared_buffers` ≈ 1 GB fit with wide margin.
- PostgreSQL 16 or 17 on the same VM at first; a separate database host only
  when measured load says so.
- No public inbound ports except through a tunnel or reverse proxy that
  exposes the API and hides `/ready` and `/metrics` (B-5).
- Backups: nightly `pg_dump` encrypted with age to the offsite remote, plus a
  monthly restore drill — the same discipline as MOVE.
- Separate credentials from MOVE: its own SSH key, its own database role, its
  own service credentials issued with `bootstrap:credential`.

## 5. Cost estimate (excluding VAT, checked 2026-12-02)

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
| D-0 | Close H-1…H-4 in reviewed PRs | CI green; a test starts the production entry against Postgres and `/ready` reports `"persistence":"postgres"` |
| D-1 | Owner orders the VM and adds a fresh SSH key from their own device | Host-key fingerprint read by the owner matches the first connection |
| D-2 | Install Node 20+, PostgreSQL, create role and database | `psql -c 'select version()'` as the CORE role |
| D-3 | Deploy the built artefact, run `npm run db:up` | `npm run db:status` shows 22 applied, 0 pending |
| D-4 | Start API and relay as services | `/ready` returns `ready` + `postgres` from inside the host; restart keeps data |
| D-5 | Expose the API only | From outside: API answers, `/ready` and `/metrics` do not |
| D-6 | Load test on authenticated routes | Recorded RSS, CPU and p99 against agreed ceilings |
| D-7 | Backup and isolated restore drill | Restored row counts match; timings recorded |
| D-8 | Issue MOVE's service credential; MOVE calls stay behind a flag | Contract tests in ceezr pass against the deployed CORE |

Rollback at every step: stop the CORE services; MOVE does not depend on CORE
until D-8, and D-8 is flag-gated.
