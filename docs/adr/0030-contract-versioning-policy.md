# ADR 0030 — Contract versioning and compatibility policy

**Status:** accepted (owner master execution directive, 2026-12-12)
**Date:** 2026-12-12
**Deciders:** architecture
**Touches:** ADR 0022 (integration through CORE), `docs/governance/CONTRACT_REGISTRY.md`

## Decision

1. **Every contract carries an explicit version** in its file name
   (`<name>.v<N>.schema.json`, `core-v1.yaml`, `<registry>.v<N>.json`) and in the
   event envelope (`event_version`).
2. **Compatible (same version):** adding an OPTIONAL property, adding an
   optional response field, adding an enum value only to a field a consumer
   is documented to treat as open, relaxing a bound, adding a new route or
   a new event. Every payload valid under the previous text must stay valid.
3. **Breaking (new version file):** removing or renaming a property, making an
   optional property required, narrowing a type, bound or enum, changing
   meaning or units. The old version keeps being produced/accepted in parallel
   until every consumer in `contracts/registry.json` has moved; the change and
   its migration steps are written in `docs/event-catalog.md` (events) or the
   OpenAPI changelog (HTTP).
4. **Enforced by tests, not review alone.** `tests/contract-compat.test.ts`
   keeps a frozen copy of the examples of every published version
   (`tests/fixtures/contract-compat/`) and proves that the current schema still
   accepts each of them; a breaking edit fails CI. Producer-side, every schema's
   own examples must validate. (Status: the test is introduced by the first additive
   upgrade under this policy — the order/fulfillment `location` change — and this
   line is updated when it lands.)
5. **No shared change merges while it breaks a consumer.** The cross-repository
   registry check and the consumer-compatibility CI job run Market's real suites
   against the CORE commit under review; a CORE change that needs consumer edits
   lands together with (or after) those consumers' PRs and is announced with the
   CORE SHA each consumer pins.
