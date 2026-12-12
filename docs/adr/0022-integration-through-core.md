# ADR 0022 — Integration through CORE; repositories stay separate

- **Status:** accepted (owner instruction, 2026-12-03)
- **Date:** 2026-12-03
- **Touches:** ADR 0001 (three independent repositories), ADR 0002 (CORE
  ownership boundary), ADR 0003 (CORE is the source of truth for identity),
  ADR 0021 (identity public handle). Mirrors Move Pro (formerly Ceezr) ADR 0339 (owner
  instruction `O-8`).

## Context

`uxxxug/ceezr` (MOVE — former repository name; the product is now WASLA Move Pro, `uxxxug/wasla-move-pro`, and the old project is archived as `uxxxug/waslah-move`) was live. It issues the Wasla ID (`WSL-…`) and holds the
trust network (relationships, endorsements, circles) under the label
`MOVE_TO_CORE`, because no CORE is deployed. `uxxxug/wasla-market` is not
deployed. The owner asked for one system as the user sees it — one account,
one identity, one network, connected trust, consistent permissions — and in
the same instruction kept the repositories separate.

## Decision

1. **Repositories and databases stay separate** (ADR 0001 unchanged). The
   system is unified through CORE, its versioned contracts and its events; no
   shared database, no cross-database read, no foreign key across a boundary.
2. **The network is CORE's by ownership.** `docs/data-ownership.md` now lists
   Network relationship, Endorsement, Circle, Circle membership and Circle
   consent log. This is an ownership-boundary change, hence this ADR.
3. **MOVE is a temporary steward** of the Wasla ID and the network. CORE writes
   no second copy before a later ADR names the switch point for that entity.
4. **Identity moves gradually, never in bulk.** Existing `WSL-` codes do not
   change. Linking is idempotent by the existing unique keys
   (`identity(source_system, legacy_id)`, `identity_link(channel_type,
   external_id)`, `identity_public_handle.wasla_code`); a channel already
   linked to another identity is never merged automatically. The phases
   (I0…I3) and their rollbacks are in Move Pro ADR 0339.
5. **Deployment.** CORE is not deployed on MOVE's current server. An independent
   server is specified and costed separately; contract and design work does
   not wait for it.
6. **MARKET** is integrated against CORE's contracts, and is not enabled
   commercially before payment, accounting, compliance and operations are
   ready.

## What this ADR does not do

No migration, no route, no event, no producer. ADR 0008's closed list of
synchronous paths is unchanged.
