# Operations CI gates (2026-12-12)

Checks added by the ops/DR batch. None replaces, weakens or skips an existing gate.

| Gate | Job | What fails it |
|---|---|---|
| Alert rules name only exported metrics | `verify` → `node scripts/check-alert-rules.mjs --self-test` | a rule in `deploy/observability/alerts.yml` naming a metric outside CORE's catalogue (`src/platform/observability/metrics.ts`) or the backup textfile set; a bare histogram name; a rule without `severity`; a self-test that no longer catches an unknown name |
| Integration matrix is generated | `verify` → `node scripts/integration-matrix.mjs --check` | §2 of `docs/integration-matrix.md` differs from `contracts/registry.json`, or a contract matches no integration domain |
| promtool + live Prometheus | `container` | `promtool check config` / `test rules` fail; the profile boots but the API target is not up, the 13 rules are not loaded, or the backup just taken is not visible |
| Multi-site DR drill | `backup-dr` → `deploy/backup/dr-drill.sh` | any of its 27 steps — including the refusals, each checked for the RIGHT reason (no recipient, malformed recipient, no destination, a set that already exists on the run site, replica overwrite, tampered ciphertext, wrong key, edited manifest, manifest of another artefact, existing target; the backup role writing, dropping, creating a table/schema/role/database) and a scan proving no plaintext `PGDMP` file exists anywhere the drill wrote |
| Compose bundle exposes nothing unauthenticated | `verify` → `node scripts/check-compose-exposure.mjs --self-test` | any service other than the TLS edge (`proxy`) publishing on an address other than the literal `127.0.0.1` (a variable bind counts as a failure); `postgres`, `migrate`, `relay`, `node-exporter`, `backup` publishing any port |
| Roadmap freshness (hardened 2026-12-13) | `verify` → `scripts/check-roadmap.mjs`, now on push AND pull_request; `scripts/check-roadmap.selftest.sh` | implementation changed without ROADMAP.md in the pushed range (push) or in the PR (pull_request); a branch's first push is compared with its merge-base on `origin/main` instead of being skipped; a forced push (rebase, `github.event.forced`) whose `before` is not an ancestor of the new head is compared the same way — the whole branch must carry a ROADMAP.md change (run 49041539690 had failed closed on the unfetched old head); an unresolvable range fails in CI instead of passing |
| Third-party apt sources do not gate the drill (2026-12-14) | `container` and `backup-dr` → their apt steps | the runner image's `packages.microsoft.com` source answered 403 and `apt-get update` exited 100 before the drill ran (run 49204148294); both jobs that call apt now delete that source before `apt-get`, so only Ubuntu and PGDG are consulted — the drill itself is unchanged |
| Runtime role is least-privilege (2026-12-17) | `container` → "Runtime role is least-privilege and owns what the migrations made" | `wasla_core_app` holds SUPERUSER/CREATEDB/CREATEROLE/REPLICATION/BYPASSRLS, a `public` table is owned by another role, a `wasla-core-*` session runs as another role, or the runtime role can `CREATE ROLE` / `CREATE DATABASE` |
| Cross-repo integration stack | `integration-stack` → `deploy/stack/up.sh` + `contract-checks.mjs` | any of the 25 contract checks against real CORE, Trust and Tools (`docs/integration-matrix.md` §3) |

Host resources: Prometheus/Alertmanager bind the literal `127.0.0.1` on their deployment ports
9090/9093 in `container` as on a real host — they have no authentication, so the bind address is
not an input (2026-12-13; it was `${CORE_OBS_BIND}`, which a host could set to `0.0.0.0`); the stack binds `127.0.0.1:18190–18195, 18543–18544` on its own
runner. All credentials are minted at run time and masked; none is in the repository.
