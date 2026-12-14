# ADR 0033 — Tool permissions are decided by CORE through one additive synchronous path

**Status:** accepted (owner directive §12: "tools.execute authorized via Core", 2026-12-13); the role grant beyond `platform_admin` is not decided here
**Date:** 2026-12-13
**Deciders:** identity-access, tool plane
**Touches:** ADR 0008 (closed list of synchronous paths), ADR 0025 (tool plane outside CORE), ADR 0030 (contract versioning), `POST /v1/tools/access/check`

## Context

The owner directive (§12) requires that running a tool and approving a high-risk
tool run be authorized by CORE, not by a shared operator credential held by the
tool plane. CORE had no permission for either: the published `Permission` enum
ends at `session.issue`.

The obvious change — adding `tools.execute` and `tools.approve` to `Permission` —
was measured first and is **breaking** under ADR 0030 / R-3: an added enum value
in a response schema breaks every consumer that validates against a closed enum
(`scripts/lib/contract-compat.mjs`, rule C1, which is not waivable). The C1 gate
failed for `GET /v1/sessions/current` (Market, Trust, Tools, Move Pro vendored)
and `POST /v1/access/check`. The gate was not weakened.

ADR 0008 keeps a closed list of synchronous paths between systems
(`/v1/access/check`, `/v1/sessions/current`) and requires a new ADR for any
addition. This is that ADR.

## Decision

1. **Tool permissions are a separate closed vocabulary.** `ToolPermission` =
   `tools.execute` | `tools.approve`, kept outside the v1 `Permission` enum, so
   no existing v1 response can ever carry a value its consumers do not know.
2. **One additive synchronous path is added to ADR 0008's list:**
   `POST /v1/tools/access/check` with body `{permission: ToolPermission,
   organization_id?}` answering `{allowed, principal_id, permission}`.
   Authenticated (the caller's own CORE session), unknown permission → 400,
   the same organization rule as `/v1/access/check`. It writes nothing.
3. **Grant:** both tool permissions to `platform_admin` only
   (`ROLE_TOOL_PERMISSIONS`). Every other role is refused.
4. **The tool plane fails closed on this path:** unreachable CORE or an answer
   outside the contract refuses the run; `allowed !== true` refuses it.
   Approver and requester of a high-risk run are distinct principals (enforced
   by the tool plane, not by this path).

## Consequences

- ADR 0008's closed list becomes three paths. No other caller than the tool
  plane is declared for the new one in `contracts/registry.json`.
- Existing consumers are unaffected (additive under ADR 0030); consumers that
  pin or vendor `core-v1.yaml` carry a time-boxed waiver until they refresh.
- A session revoked in CORE stops authorizing tool runs on the next request;
  nothing is cached by the tool plane.

## Alternatives rejected

- **Add the values to `Permission`.** Breaking (C1); would need a v2 contract.
- **Let the tool plane decide from roles in `GET /v1/sessions/current`.** Moves
  the permission decision out of CORE, against §12 and ADR 0003/0027.
- **A service-credential check only.** Authorizes the tool plane, not the person
  who asked for the run.

## Not decided here

- Granting `tools.execute` / `tools.approve` to `org_admin`, `service` or any
  other role — owner decision.
- Whether CORE ingests the tool plane's audit log (no CORE endpoint exists).
