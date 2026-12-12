/**
 * Seeding the Saudi reference geography into CORE.
 *
 * The shipped registry is turned into a `wasla.geography.dataset.v1` snapshot
 * and written through `GeographyService.importDataset`, the same path any
 * licensed dataset takes. That gives the seed what it lacked before (defects
 * D1, D2 and D4 in docs/geography-registry.md):
 *
 * - both names are stored: `name` (Arabic) and `name_en` (English);
 * - a re-run never overwrites: rows are created, `null` columns (for example
 *   the English names of regions an older seed wrote Arabic-only) are filled,
 *   and any stored value that differs from the registry is drift that refuses
 *   the import with a report;
 * - provenance is persisted: each run is a `geography_import` row with the
 *   source, edition, retrieval date and content hash, and the rows it wrote
 *   point back at it.
 */
import { SAUDI_GEOGRAPHY, registryProblems, type GeographyRegistry } from "./sa-registry.js";
import { DATASET_FORMAT, type GeographyDataset } from "./dataset.js";
import type { GeographyService, ImportReport } from "./service.js";

/** ISO's Online Browsing Platform entry for ISO 3166-2:SA. */
export const ISO_3166_SA_URL = "https://www.iso.org/obp/ui/#iso:code:3166:SA";

export function registryDataset(registry: GeographyRegistry = SAUDI_GEOGRAPHY): GeographyDataset {
  return {
    format: DATASET_FORMAT,
    dataset: `${registry.country.country_code.toLowerCase()}.regions`,
    version: registry.version,
    provenance: {
      source: registry.provenance.source,
      edition: registry.provenance.edition,
      source_url: ISO_3166_SA_URL,
      // Region codes and names are a published standard, not a licensed
      // dataset; the registry states no licence and none is invented here.
      licence: null,
      retrieved_on: registry.provenance.edition,
      test_only: false,
      scope: registry.provenance.scope,
    },
    country: {
      country_code: registry.country.country_code,
      name_ar: registry.country.name_ar,
      name_en: registry.country.name_en,
      default_currency: registry.country.default_currency,
      default_locale: registry.country.default_locale,
      default_timezone: registry.country.default_timezone,
    },
    regions: registry.regions.map((region) => ({
      code: region.code,
      name_ar: region.name_ar,
      name_en: region.name_en,
    })),
    cities: [],
    districts: [],
  };
}

/**
 * Imports the registry. Returns the import report; a `refused` outcome means
 * stored data disagrees with the registry and nothing was changed.
 */
export async function seedSaudiGeography(
  geography: GeographyService,
  correlationId: string,
  registry: GeographyRegistry = SAUDI_GEOGRAPHY,
  options: { dry_run?: boolean } = {},
): Promise<ImportReport> {
  const problems = registryProblems(registry);
  if (problems.length > 0) {
    throw new Error(`refusing to seed an inconsistent registry: ${problems.join("; ")}`);
  }
  return await geography.importDataset(registryDataset(registry), {
    correlation_id: correlationId,
    ...(options.dry_run === true ? { dry_run: true } : {}),
  });
}
