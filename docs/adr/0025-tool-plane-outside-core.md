# ADR 0025 — The tool registry contract belongs to CORE; the tool plane runs outside it

**Status:** proposed — contract published, no runtime, no migration, no event producer
**Date:** 2026-12-09
**Related:** ADR 0002 (ownership boundary), ADR 0007 (no direct MOVE ↔ MARKET), ADR 0022 (integration through CORE), `docs/tool-registry-contract.md`

## Context

The engineering mandate asks for a general capability to ingest, verify, run, update
and retire externally sourced tools. Before this change nothing of the kind existed:
no registry, no adapter contract, no isolation policy, no planner — a search across
the six repositories returned nothing.

Two failures are worse than the gap:

1. **Import mistaken for integration.** Copying a project's files, or a green CI run,
   is taken as proof the tool works. The distinction "present in the repository" and
   "available to use" then disappears.
2. **Unbounded privilege.** An accepted tool is granted host access because it says it
   needs it.

Both are ownership questions as much as engineering ones, so they get an ADR before
code lands in a product repository.

## Decision

1. **CORE owns the contract, not the machinery.** `contracts/tools/` publishes the
   shape of a manifest and of a record (lifecycle state plus the evidence that
   justifies it). CORE does not host a registry, an adapter, a runner or a planner.
2. **The tool plane runs outside CORE** as its own service, with isolated runners
   executing one tool invocation per request. Runners return measured facts; they never
   write registry state and never announce success.
3. **Success is a value that carries evidence.** "Requested", "started", "completed"
   and "verified" stay four distinct facts. A tool is `accepted` after a scan and
   `available` only after a health check evidenced against the reviewed artifact
   digest. A record cannot express "available with no evidence".
4. **Products ask by capability contract, never by tool name.** Replacing an
   implementation is a registry change, not a product change, and no product imports
   another's truth.
5. **Isolation is derived, not requested.** Declared needs are inputs to a policy that
   clamps them; a request above the ceiling is reduced and the reduction is recorded.

## Consequences

- MOVE, MARKET and TRUST integrate through a capability contract that CORE publishes,
  so none of them knows which tool serves it. This satisfies ADR 0007 by construction:
  there is no path from one product to another's tool.
- The registry needs its own service, database and backups. It should not be stood up
  before the hosting decision (D-7) is made.
- Runners become a new attack surface. The isolation work in this ADR's implementation
  proves the policy arithmetic, not the sandbox.
- A tool with local patches keeps a digest that no longer matches upstream reviewed
  bytes; the record must say so rather than quietly normalise it.

## Alternatives rejected

- **A CORE module that also executes.** Puts an execution path inside the shared layer
  whose blast radius is every product, and makes CORE a repository of every tool.
- **A registry without lifecycle evidence.** Collapses `accepted` into `available` —
  exactly the failure the mandate names.
- **Per-product registries.** Duplicates truth three ways, against ADR 0002.

## Not decided here

- Hosting and who operates the control plane (D-7).
- Who approves high-risk tools, and on what cadence.
- Update and rollback policy per tool kind.
- Where the implementation repository lives; the contract is valid either way.
