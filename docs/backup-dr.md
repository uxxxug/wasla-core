# Backup, restore and disaster recovery — multi-site design (2026-12-12)

Owner decisions this follows: hosting is a project-owned local server (D-1); backup and DR are
**multi-site**; no document may claim an off-site copy before one is proven. Status labels are
VERIFIED / PARTIALLY VERIFIED / NOT VERIFIED / BLOCKED, each with its evidence.

**Short answer: the backup → encrypt → replicate → destroy the run site → restore → verify → serve
chain is VERIFIED on every push, on a CI runner, with three directories that stand in for three
sites. No real backup site or recovery site exists yet, and no production backup of CORE is being
taken (CORE is not deployed, `hosting-readiness.md` §8).**

**What this does NOT prove (read before citing any VERIFIED below):**

- The three "sites" in the drill are three directories on ONE CI runner (one disk, one machine,
  one failure domain). That is a mechanism test, **not production multi-site DR**.
- The `rclone:` replication path and object-lock immutability on a remote are **NOT VERIFIED** —
  no remote exists and none may be created without the owner.
- There is **no production CORE**, so no production backup exists (D-1).
- Market and Move Pro are **not in** the backup drill or the integration stack.
- Sites, providers, regions, key holders, retention, RPO/RTO targets and the alert receiver all
  need **owner approval** (§9); nothing here selects or activates any of them.

## 1. Sites

| Site | Role | Today |
|---|---|---|
| Run site | the project-owned server running CORE, PostgreSQL, the backup job | BLOCKED — D-1, the owner orders/installs the machine |
| Backup site | a second, independently administered place that receives every encrypted artefact, write-once | BLOCKED — no site, no credentials (owner decision B-1 below) |
| Alternate recovery site | a third place, in a different failure domain, where a restore can run if the run site is lost | BLOCKED — no site (owner decision B-2) |

In CI (`backup-dr` job, `deploy/backup/dr-drill.sh`) the three sites are three directories on one
runner. That proves the procedure and its refusals, not geography.

## 2. The pipeline (`deploy/backup/`)

| Step | Script | What it guarantees | Status |
|---|---|---|---|
| Backup | `backup.sh` | A psql coprocess holds one `REPEATABLE READ READ ONLY` snapshot; `pg_dump --snapshot` streams **straight into `age`** — plaintext never touches disk. Per-table row count and order-independent md5 (`stats.sql`), server version and applied migrations are read in the **same** snapshot and written to `<svc>-<stamp>.manifest.json` (`wasla-backup-manifest/1`), with `.sha256` of the ciphertext. Refuses (exit 2, writes nothing) without a recipient, with a malformed one, or without a destination (`BACKUP_DIR`). **Write-once on the run site:** refuses when a set with the same name exists, and publishes by hard link (`ln` cannot replace an existing file; `mv` silently would — the defect fixed 2026-12-13). **Post-write verification:** re-reads the published artefact and checks its sha256 against the `.sha256` file and the manifest, its size, and the `age-encryption.org/v1` header; any mismatch withdraws the set (exit 1). Published files are `0444`. | VERIFIED (CI `backup-dr`, `container`) |
| Replicate | `replicate.sh` | `BACKUP_SITES="backup=file:///… recovery=rclone:remote:path"`. Write-once: refuses when the target exists, copies are `0444`, each copy is read back and its sha256 compared. Never deletes. | VERIFIED for `file://`; NOT VERIFIED for `rclone:` (no remote exists) |
| Restore + verify | `restore-verify.sh` | Checks the artefact/sha256/manifest triple, that the manifest is `wasla-backup-manifest/1` and names THIS artefact, that the restoring server's major version is not older than the source's (both versions are printed), refuses an existing target database, `age -d | pg_restore --exit-on-error --single-transaction`, then recomputes `stats.sql` and the migration list on the restored database and compares them to the manifest. | VERIFIED |
| Drill | `dr-drill.sh` | Seeds real CORE data through CORE's own migrations, bootstrap CLIs and API; backs up; replicates to two sites; **destroys the run site**; proves the refusals (tampered ciphertext, wrong key, edited manifest, manifest of another artefact, existing target; no recipient, malformed recipient, no destination, an existing set on the run site left byte-for-byte untouched; the backup role cannot write, drop, or create a table, schema, role or database) — **each checked for its specific reason**, not merely a non-zero exit; restores from the recovery site; boots CORE on the recovered database (`/ready` = postgres, a known identity answers `created:false`); scans every file it wrote for a plaintext `PGDMP` header; writes `evidence.json`. | VERIFIED — 27 steps, local PG 18.7 (2026-12-13) and CI PG 17 |
| Bundle drill | `deploy/restore-drill.sh` | Same decrypt-and-compare against the compose bundle. | VERIFIED (CI `container`) |

Measured (local, PostgreSQL 18.7, 2026-12-13, shared 2-CPU machine): 40 tables, 183 rows,
28 migrations; restore 0.3–1.0 s; drill recovery (restore + CORE serving) 1.2–2.4 s. These bound the procedure on a tiny database; they are
not production RTO figures.

## 3. Encryption and key custody

- `age`, X25519 recipients. The run site holds **only public keys** (`CORE_BACKUP_AGE_RECIPIENT`).
  The private key lives offline with the owner; a restore drill brings it in as a file
  (`CORE_BACKUP_AGE_IDENTITY`) and removes it afterwards.
- Several recipients are allowed (space-separated), so a second, separately held key can decrypt
  if the first is lost. Which people hold keys is owner decision B-4.
- Integrity: sha256 of the ciphertext, plus content statistics in the manifest. A wrong key, a
  flipped byte or an edited manifest are each refused in the drill.

## 4. Separated privileges

| Principal | Can | Cannot | Evidence |
|---|---|---|---|
| `wasla_backup` (`deploy/postgres/roles.sql`) | `LOGIN`, `pg_read_all_data`, `BYPASSRLS` (so RLS never silently shortens a dump), `default_transaction_read_only=on` | write, `DROP`, `CREATE TABLE` in `public`, `CREATE SCHEMA`, `CREATE DATABASE`, create roles — enforced by privileges, **not** by the read-only default, which any session can `SET` off (every drill step does exactly that first) | drill steps `backup_role_cannot_write/drop/create_table/create_schema/create_role/create_db`. Residual: like every role it may create TEMP tables (PostgreSQL grants `TEMP` to `PUBLIC`); that touches no persistent data. No `SECURITY DEFINER` function exists in `db/` (checked 2026-12-13) |
| Restore principal (`RESTORE_ADMIN_URL`) | create the scratch target database | — it is a different credential from the backup one and is only used on the recovery site | `restore-verify.sh` |
| Replication writer | create new objects on a site | overwrite or delete (write-once by the script; for a remote, by the bucket's object lock) | drill `replicate_refuses_overwrite`, `site_copy_read_only` |
| Owner (offline) | decrypt; delete or shorten retention on a remote | — | not in any file on the host |

## 5. Immutability, versioning, retention

- **Local run site:** `BACKUP_KEEP` generations (default 14). Retention on the run site is
  convenience, not protection.
- **Backup / recovery sites:** the protection must come from the site, not from the host:
  S3-compatible object storage with **Object Lock (compliance mode)** and versioning, or an
  append-only target; the host's credential has `PutObject` and no delete. `replicate.sh` passes
  `--immutable` to rclone. NOT VERIFIED — no remote exists.
- Proposed retention (non-production default, owner to approve, B-3): 14 daily, 8 weekly,
  12 monthly; object-lock period ≥ the daily window.

## 6. RPO / RTO per critical service — proposals, not commitments

| Service | Data | Proposed RPO | Proposed RTO | Basis today |
|---|---|---|---|---|
| CORE (identity, links, money, outbox) | PostgreSQL | 24 h with nightly logical dumps; ≤ 15 min needs WAL archiving (not built) | 4 h | drill recovery 4.3 s on 183 rows; production size unmeasured |
| Trust | its own PostgreSQL | 24 h | 8 h | same scripts apply (`BACKUP_SERVICE=wasla-trust`); NOT VERIFIED for Trust |
| Market | Supabase | — | — | Market's own pipeline; **no backup is being taken** (Market RISK-0055, §9) |
| Move Pro | Supabase | — | — | Move Pro's own; NOT VERIFIED here |
| Tools | `STATE_DIR` snapshot | 24 h | 8 h | file copy; NOT VERIFIED |

The owner approves or replaces these numbers (B-3). Nothing here claims they are met in production.

## 7. Runbooks

### runbook-core-api-down

`CoreApiDown` / `CoreApiAbsent`. 1) `docker compose -f deploy/compose.yaml ps` — is `api` running
and healthy? 2) `docker compose logs --tail 200 api` — a refused start names its reason (missing
`DATABASE_URL`, migration not applied). 3) `docker compose exec api wget -qO- localhost:8080/ready`
— `postgres` must appear. 4) If the database is gone, go to **runbook-restore**. 5) If a release
caused it, roll back (§8).

### runbook-backup-failed

`BackupMissing` / `BackupStale` / `BackupReplicaStale`. 1) Read the last JSON line of the backup
job (`component:"backup"`): `refused` with `no_age_recipient` means the recipient is not set —
fix `CORE_BACKUP_AGE_RECIPIENT`, never remove encryption. 2) `failed` from `pg_dump` — check the
`wasla_backup` role and password. 3) Replica stale — the site is unreachable or full; the run-site
artefact is still there; re-run `replicate.sh`, which refuses to overwrite what already arrived.
4) Take a backup by hand and confirm the alert clears.

### runbook-restore

1) Pick the newest artefact on the recovery site; copy its `.dump.age`, `.sha256`,
`.manifest.json`. 2) Bring the owner's age identity onto the restore host as a file, mode 600.
3) `RESTORE_AGE_IDENTITY=… RESTORE_ADMIN_URL=… bash deploy/backup/restore-verify.sh <artefact> <new_db>`
— it must print `"result":"match"`; anything else is not a restore. 4) Point CORE at the new
database, start `api` and `relay`, check `/ready`. 5) Remove the identity file. 6) Record the
times. `RestoreDrillOverdue` fires when no drill has succeeded for 35 days.

## 8. Deployment rollback, secrets, service authentication

- **Rollback:** images are built from a commit; roll back by redeploying the previous commit's
  image. Migrations are forward-only on a live database: before applying a migration, take a
  backup (`--profile backup run backup`) — the rollback for a bad migration is a restore, not a
  down-migration on production data.
- **Secrets:** none in the repository. `deploy/core.env.example` lists names only; the filled
  `core.env` lives on the host, mode 600, never committed. CI mints throw-away credentials at run
  time and masks them. The age private key is never on the host.
- **Service-to-service:** CORE service credentials minted by CORE's bootstrap, per product,
  system derived from the credential; HMAC-signed event delivery over https
  (`CORE_EVENT_SIGNING_SECRET` ≥ 32 chars); Tools' admin token; no shared sessions. Exercised by
  the `integration-stack` job (`docs/integration-matrix.md` §3).
- **Observability:** `docs/observability.md`; alert rules `deploy/observability/alerts.yml`
  (13 rules, promtool unit tests, `scripts/check-alert-rules.mjs` refuses a rule on a metric that
  does not exist). Alertmanager routes to a placeholder receiver: BLOCKED-OPS-4, nobody is paged.

## 9. BLOCKED — needs the owner

| ID | Need | Why | Can be done before | Impact of delay | Decision needed |
|---|---|---|---|---|---|
| D-1 | the project-owned run server | nothing runs in production without it | everything in this file, in CI | no production backup of CORE can exist | order/install the machine |
| B-1 | backup site + a write-only credential with object lock | off-site copy; host compromise must not delete backups | `replicate.sh` rclone path is written | a lost run site loses every backup | provider, region, who holds the delete credential |
| B-2 | alternate recovery site | restore where the run site is not | the drill already restores from "recovery" | recovery depends on rebuilding the run site | provider/location |
| B-3 | RPO/RTO and retention approval | §5–6 are proposals | — | targets cannot be tested against | approve or replace |
| B-4 | age key holders (≥ 2, offline) | one lost key = no restore | the scripts accept several recipients | — | who holds keys |
| OPS-4 | alert receiver (who is paged, how) | alerts that page nobody | rules and routing exist | failures go unnoticed | channel and on-call person |
