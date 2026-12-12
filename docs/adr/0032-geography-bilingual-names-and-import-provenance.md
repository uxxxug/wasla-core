# ADR 0032 — Bilingual reference geography, drift-refusing imports and persisted provenance

**Status:** accepted (Core Geography track, 2026-12-13); exposing the new fields over HTTP is an open owner decision (see `docs/geography-contract-decision.md`)
**Date:** 2026-12-13
**Deciders:** architecture, geography
**Touches:** ADR 0002 (CORE owns reference geography), ADR 0009 (no events for reference churn), ADR 0030 (contract versioning), migration `0029_geography_bilingual_provenance`

## Context

Measured on `main` at `743920c` against a real PostgreSQL 18 database:

- **D1 — English names were not persisted.** `sa-registry.ts` carries `name_en`
  for the country and all thirteen regions, but `sa-seed.ts` passed only
  `name_ar` to the service, and no geography table had a column for an English
  name. After a seed, zero rows held a Latin-script name.
- **D2 — re-seeding overwrote silently.** `registerCountry` is an upsert. With
  `country.name` set to `EDITED`, a second seed restored the Arabic name and
  reported success; nothing recorded that a stored value had been replaced.
  `addRegion` returned an existing region unchanged and equally silently, so a
  region whose name differed from the registry was never reported either.
- **D3 — the operator command did not run.** `npm run geography:seed` failed
  with `sh: vite-node: not found`; `vite-node` is not a dependency of this
  repository (the same is true of `replay`, `revive` and `bootstrap:credential`).
- **D4 — provenance was a log line.** Source and edition were printed once and
  never stored; there was no content hash, so two runs could not be shown to
  have imported the same snapshot.
- The seed tests ran only against the in-memory store.

The launch scope is the whole of Saudi Arabia, and the structure has to admit
other countries (GCC, Jordan, Egypt, Yemen) later without a redesign. No
licensed city, district or coordinate dataset with clear terms is available to
this track (see `docs/geography-registry.md` §External data required).

## Decision

1. **Names are bilingual and never derived.** `name` stays the official name in
   the country's own language (Arabic for SA) and is unchanged in meaning;
   `name_en` is added to `country`, `region`, `city`, `service_area` and the new
   `district`, nullable, with a `CHECK` that refuses a blank. `null` means "no
   source has supplied it", never "same as `name`".
2. **One import path.** Reference data enters through
   `GeographyService.importDataset`, which accepts a
   `wasla.geography.dataset.v1` snapshot (`src/modules/geography/dataset.ts`).
   The shipped Saudi registry is converted to one (`registryDataset`), so the
   seed and any future licensed dataset take the same path.
3. **Create and fill; never overwrite.** An import may create rows and may fill
   a column that is still `null` (compare-and-set: `UPDATE … WHERE col IS NULL`,
   row count checked). A stored value the dataset disagrees with is **drift**:
   the whole import is refused, nothing reference-wise is written, and the
   report lists every difference (`entity`, `key`, `field`, `stored`,
   `incoming`, `reason`). A fill that loses a race to another writer is a 409 and
   rolls the whole transaction back. Changing a stored name or code is an owner
   action, not a side effect of a re-run.
4. **Every attempt is recorded.** `geography_import` stores dataset, version,
   source, source edition, source URL, licence, retrieval date, the sha256 of the
   canonical dataset JSON, the `test_only` flag, the outcome
   (`applied`/`unchanged`/`refused`) and the report, in the same transaction as
   the rows it writes and an audit entry `geography.import.<outcome>`. Every
   country, region, city and district an import creates or fills carries
   `source_import_id`.
5. **Codes.** `city.city_code` is the licensed source's code, unique per
   country (`city_country_code_city_code_key`), `null` for hand-entered cities.
   `city.legacy_codes` is **append-only**: a code the source retired is kept so
   old references still resolve; a dataset that drops a stored legacy code, or
   that reuses a retired code, or that retires a code a stored city still
   carries (a recode), is drift. A hand-entered city with the same name in the
   same region as an incoming coded city is drift too: linking the two is an
   owner decision. `district.code` is unique per city.
6. **Coordinates carry their source.** An imported city must name a
   `coordinate_source`; the importer refuses out-of-range points and the exact
   origin `(0, 0)` (the usual result of a missing value). Moved coordinates are
   drift.
7. **Licensing is enforced, not assumed.** A dataset that carries cities or
   districts must state a licence and a source URL unless it is marked
   `test_only`. The operator command refuses `test_only` datasets outright.
8. **Multi-country readiness without invented rules.** `country` gains
   `default_locale` (canonical BCP 47) and `default_timezone` (IANA), both
   nullable. Region codes are validated as ISO 3166-2 of *their own* country.
   Tax stays a `TaxPolicy` keyed by `country_code` (`src/modules/money/policy.ts`,
   ADR 0029 §6); geography stores no tax column. Currency stays
   `default_currency`.
9. **Addresses are a shape, not a table.** `src/modules/geography/address.ts`
   validates the published Saudi National Address components (SPL). No CORE
   requirement asks CORE to store addresses, so it stores none.
10. **core-v1 is not changed.** HTTP responses are projected to exactly the
    documented v1 properties (`src/modules/geography/v1.ts`); no request body
    changes. Whether and how to expose the new fields is the decision recorded
    in `docs/geography-contract-decision.md` (additive v1 refresh coordinated
    with Move Pro's vendored copy, or a `/v2` geography surface).
11. **The seed command runs.** `geography:seed` builds and runs the compiled
    entry (`tsc -p tsconfig.build.json && node dist/…`); exit 0 applied or
    unchanged, 3 refused (drift), 2 usage, 1 failure; `--dry-run` writes nothing.

## Consequences

- Rolling back migration 0029 drops the English names, codes, districts and
  import records it added; `name` and every pre-0029 column are untouched.
- Databases seeded before 0029 hold Arabic names with `name_en` null; the next
  seed fills them (outcome `applied`, 16 fills) instead of overwriting anything.
- Cities, districts and service-area boundaries remain empty in production until
  a licensed, dated source is obtained; the importer, validation and fictional
  `test_only` fixtures are in place for it.
- The projection layer means a field added to the domain cannot leak into v1
  by accident; exposing one is a deliberate contract change.
