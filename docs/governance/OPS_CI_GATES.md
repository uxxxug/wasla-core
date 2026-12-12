# Operations CI gates (2026-12-12)

Four checks added by the ops/DR batch. None replaces, weakens or skips an existing gate.

| Gate | Job | What fails it |
|---|---|---|
| Alert rules name only exported metrics | `verify` → `node scripts/check-alert-rules.mjs --self-test` | a rule in `deploy/observability/alerts.yml` naming a metric outside CORE's catalogue (`src/platform/observability/metrics.ts`) or the backup textfile set; a bare histogram name; a rule without `severity`; a self-test that no longer catches an unknown name |
| Integration matrix is generated | `verify` → `node scripts/integration-matrix.mjs --check` | §2 of `docs/integration-matrix.md` differs from `contracts/registry.json`, or a contract matches no integration domain |
| promtool + live Prometheus | `container` | `promtool check config` / `test rules` fail; the profile boots but the API target is not up, the 13 rules are not loaded, or the backup just taken is not visible |
| Multi-site DR drill | `backup-dr` → `deploy/backup/dr-drill.sh` | any of its 18 steps — including the refusals (no recipient, malformed recipient, overwrite, tampered ciphertext, wrong key, edited manifest, existing target) |
| Cross-repo integration stack | `integration-stack` → `deploy/stack/up.sh` + `contract-checks.mjs` | any of the 25 contract checks against real CORE, Trust and Tools (`docs/integration-matrix.md` §3) |

Host resources: Prometheus/Alertmanager bind `127.0.0.2` in `container` (the address that job
owns, `CI_JOB_ISOLATION.md`); the stack binds `127.0.0.1:18190–18195, 18543–18544` on its own
runner. All credentials are minted at run time and masked; none is in the repository.
