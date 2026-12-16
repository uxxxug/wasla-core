# ADR 0034 — Governorate tier and district reference points

**Status:** accepted (Core Geography track, 2026-12-13); no governorate data is imported — the source is an owner decision
**Date:** 2026-12-13
**Deciders:** architecture, geography
**Touches:** ADR 0002 (CORE owns reference geography), ADR 0032 (drift-refusing imports), migration `0031_geography_governorate_tier`

## Context

After ADR 0032 the model was `country > region > city > district`, with service
areas as a radius around a point. Saudi official statistics use a second
administrative tier between region and city: the 2022 census reports 13 regions
and 150 governorates, GASTAT publishes population by governorate under its own
governorate identifiers, and the Riyadh Region open-data portal names the
governorate as the second tier (sources in `docs/geography-registry.md` §٨ and
§١١). A city could not be placed in a governorate, and a district had no point
at all, so the hierarchy the directive asks for (§4.8: country > region >
governorate > city > district > address/coordinates) could not be represented.

No licensed, dated governorate list with documented reuse terms is available to
this track. The SPL National Address API exposes regions, cities and districts
behind a key; its region identifiers are its own (for example Riyadh = 1,
Al-Qassim = 4), not ISO 3166-2. A public third-party extract of SPL lookups
exists on GitHub with no stated licence and is not importable.

## Decision

1. **`governorate` is a reference table** (`governorate_id`, `region_id`,
   `country_code`, `code`, `name`, `name_en`, `status`, `source_import_id`),
   `code` unique per country (`governorate_country_code_code_key`), same
   name/code/status checks as `district`, RLS enabled. `code` is the source's
   code — never an invented one.
2. **`city.governorate_id` is nullable.** A city with no governorate is
   unplaced, not wrong; every pre-0031 city stays valid. The city's and the
   governorate's region must agree; the importer refuses a dataset where they
   do not (it is a dataset property, checked before any write).
3. **District reference point:** `district.latitude`, `longitude`,
   `coordinate_source`, all three or none (`district_coordinates_check`), in
   range, never `(0, 0)`, source non-blank. Same rules as city coordinates.
4. **Same import rules as ADR 0032.** `governorates` is an optional list in
   `wasla.geography.dataset.v1`; when absent the dataset (and its sha256) is
   unchanged, so the shipped registry's fingerprint
   `aec7417f…c754c` still matches existing `geography_import` rows. Governorates
   are created or have `name_en` filled; a rename, region move or English
   rename is drift. A city's governorate may be filled once and a move between
   governorates is drift — but only when the dataset carries governorates, so a
   dataset that says nothing about them changes nothing. A district point may be
   filled once; a moved point is drift. A stored governorate the source no
   longer lists is reported in `absent_from_source` and never deleted.
5. **Licensing applies to governorates too:** a dataset carrying governorates
   needs `licence` and `source_url` unless it is `test_only`, and the operator
   command refuses `test_only`.
6. **core-v1 is unchanged.** The new fields are dropped by the v1 projections
   like ADR 0032's; exposing them is the open decision in
   `docs/geography-contract-decision.md`.

## Not decided here

- **Which source supplies governorates, cities and districts**, and under which
  licence (SPL subscription, a data.gov.sa dataset, GASTAT) — owner decision.
- **A crosswalk between code schemes** (ISO 3166-2 region codes vs SPL region
  ids vs GASTAT governorate ids). Once a source is chosen, its ids go in
  `code`/`legacy_codes` or a dedicated crosswalk table; not built speculatively.
- **Service-area boundaries (polygons).** Service areas stay radius-based;
  where WASLA operates is a business decision, not imported data.

## Consequences

- Rollback (`0031…down.sql`) drops the table and the four columns; any imported
  governorates and district points are lost, every pre-0031 column is untouched.
  Verified up → seed → insert → down → up on PostgreSQL 18.
- Persistence declarations (column shapes, row rules, foreign keys, delete
  actions, uniqueness) and their parity gates cover the new objects.
