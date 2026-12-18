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
| OPS-13 | CI job "Independent host bundle" (`ci.yml:265`) fails at "Build and start" with the literal daemon error `Error response from daemon: failed to set up container networking: driver failed programming external connectivity on endpoint wasla-core-proxy-1 (<id>): failed to bind host port 127.0.0.2:443/tcp: address already in use` | medium / low | ACCEPTED — re-run allowed only for this exact text and port | Seen twice on 2026-12-18: run 50205559946 (job 154837077191, #172) and run 50214712762 (job 154867494981, #173), both push events, both green on `gh run rerun --failed`. Cause UNVERIFIED. `ci.yml:267-273` attributes "address already in use" to push and pull_request runs of one commit (PR #116, run 48997827636) and serialises them with `concurrency: host-bundle-${{ github.sha }}`. Measured: in 50205559946 the job (01:59:19-02:00:17Z) overlapped the pull_request run 50205568905 (01:59:41-02:01:06Z) despite the group. HYPOTHESIS: on pull_request `github.sha` is the merge commit, so the two runs land in different groups. In 50214712762 the job (03:08:52-03:09:56Z) had already failed before the pull_request run 50214719011 started (03:10:00Z), so no overlap. The two jobs also ran on different runners (`1000010720`/`1000010725`, `1000010897`/`1000010916`). That makes a cross-run collision unexplained, and the cause may be inside the job. Rule: a re-run is allowed only when the failed step is "Build and start" and the log contains exactly `failed to bind host port 127.0.0.2:443/tcp: address already in use`. Any other text, port or step is a real failure. On a third occurrence: no re-run until it is investigated (`docker ps -a`, `ss -ltnp` on the runner before `compose up`, and the group key). The result is recorded here | ops |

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
- 2026-12-18 — OPS-13 opened at the reviewer's request (round 8) and corrected in round 10, before merge.
  The earlier wording ("container networking", "Docker port-binding error on the runner, not CORE code") was
  inaccurate. The literal error is a bind conflict on 127.0.0.2:443, and its cause is UNVERIFIED (see the row).
- 2026-12-18 — OPS-10 (additive; the row above is kept). Measured in Market: the scheduled `db-backup.yml` run
  50216650601 (2026-12-18T03:22Z, head `8e8a3bf7`) succeeded. It used project ref `ppixaauyqoykrogwdxtv`, and the restore and
  compare inside the run matched 120/120 with `public_rows_total` 42. It uploaded artifact `db-backup-20261218T032311Z`, which expires
  2027-01-17. 7 of the last 8 scheduled runs succeeded. 49899259476 (2026-12-16) failed with exit 125 (HYPOTHESIS:
  `postgres:17` pulled by tag). "No scheduled backup" no longer holds, but the risk stays OPEN. Storage is GitHub only, retention is 30 days,
  a restore outside the run is UNVERIFIED, and auth/storage/vault are not covered (Market RISK-0072). The provider is the owner's decision.
