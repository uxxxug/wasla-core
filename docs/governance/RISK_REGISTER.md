# CORE operations and DR risk register

Opened 2026-12-12. Each row keeps its history: a status change is a new dated line under
"History", never an edit of the old one. Cross-repo risks are listed with their home register;
this file does not restate their status beyond what was measured here.

| ID | Risk | Likelihood / impact | Status | Controls and evidence | Owner |
|---|---|---|---|---|---|
| OPS-1 | No production backup of CORE exists, because CORE is not deployed | certain / high once deployed | OPEN — BLOCKED on D-1 | pipeline VERIFIED in CI (`backup-dr`, `container`); `docs/backup-dr.md` | owner |
| OPS-2 | Backup site and alternate recovery site do not exist; a lost run site loses every backup | — / critical | OPEN — BLOCKED (B-1, B-2) | write-once replication VERIFIED for `file://`; rclone + object lock NOT VERIFIED | owner |
| OPS-3 | Single age key: losing it makes every backup unreadable | low / critical | OPEN (B-4) | several recipients supported; key holders not named | owner |
| OPS-4 | Alerts route to a placeholder receiver; nobody is paged | certain / high | OPEN — BLOCKED | 13 rules tested by promtool; receiver needs the owner | owner |
| OPS-5 | RPO/RTO are proposals; production size and restore time unmeasured | — / medium | OPEN (B-3) | drill: 183 rows, restore 1.6 s — not representative | owner + ops |
| OPS-6 | Logical dumps only: RPO cannot be below the dump interval (no WAL archiving / PITR) | certain / medium | OPEN | documented in `backup-dr.md` §6; PITR not built | ops |
| OPS-7 | The compose backup service installs `age` from apt at run time; a mirror outage fails the backup | low / medium | OPEN | the failure is loud (`BackupStale`); a pinned image with age is the fix | ops |
| OPS-8 | Integration stack takes Trust and Tools at their default branch: their drift can turn CORE's CI red without a CORE change | medium / low | ACCEPTED — intended | heads recorded in `evidence.json`; the failure points at the drifting repo | ops |
| OPS-9 | Trust accepted CORE sessions on its product API (shared session) — F-1 | — / high | MITIGATED 2026-12-12 | Trust #71 `34be1cd` `TRUST_AUTH_MODE=native`; stack checks `sessions.*`; legacy mode removal in Trust TR-10 | wasla-trust |
| OPS-10 | Market takes no scheduled backup (secrets absent) | certain / high | OPEN — home: Market RISK-0055 / INC-0007 | measured 2026-12-12, see Market `docs/07-security/INCIDENTS.md` | wasla-market + owner |
| OPS-11 | Prometheus/Alertmanager (no authentication) bound to `${CORE_OBS_BIND}`, which a host could set to `0.0.0.0` | low / high | MITIGATED 2026-12-13 | bind hard-coded to `127.0.0.1`; `scripts/check-compose-exposure.mjs` (CI `verify`, self-test refuses a variable bind, a wildcard, a bare port, a published exporter) | ops |
| OPS-12 | `backup.sh` published with `mv`: a second run in the same second (same file name) silently replaced the existing set; no re-read after writing | low / high | MITIGATED 2026-12-13 | refuse-if-exists + hard-link publish + post-write sha256/size/age-header re-read; drill `backup_refuses_to_overwrite_existing_set`, `existing_set_untouched` | ops |
| OPS-13 | CI job "Independent host bundle" (`ci.yml:265`) fails at "Build and start" with `failed to set up container networking: driver failed programming external connectivity` (a Docker port-binding error on the GitHub runner, not CORE code) | medium / low | ACCEPTED — re-run allowed | seen twice on 2026-12-18: #172 run 50205559946 and #173 run 50214712762, both green on `gh run rerun --failed`. Reviewer rule (round 8): a re-run is acceptable only when the failure is this networking error; any other failure in the job is a real failure | ops |

## History

- 2026-12-12 — register opened with OPS-1…OPS-10 (ops_dr batch, branch `ops/multi-site-backup-dr-integration`).
- 2026-12-12 — OPS-9 opened and mitigated the same day: found by the integration stack against Trust
  `7de1a51`, fixed by Trust `34be1cd`, re-measured 25/25.
- 2026-12-13 — PR #119 review (core_ops_reviewer): OPS-11 and OPS-12 opened and mitigated in the same
  PR; drill extended from 18 to 27 steps with reason-checked refusals; roadmap gate hardened after
  push run 49003200272 (a deterministic gate failure, not a flake).
- 2026-12-18 — OPS-8 superseded by F-07 step 2/2: CORE CI checks out Market, Move Pro, Trust and Tools at
  full-SHA pins (`# consumer-pin:`), gated by `scripts/consumer-pins.mjs --check` in the Action pins job.
  Consumer drift now shows up in the CORE PR that moves a pin, not on CORE main
  (`docs/governance/CONSUMER_PINS.md`). The OPS-8 row above is kept as it was.
- 2026-12-18 — OPS-13 opened at the reviewer's request (round 8): the Docker networking error in
  "Independent host bundle" occurred twice (#172, #173). It is accepted with a re-run, and only for that error.
