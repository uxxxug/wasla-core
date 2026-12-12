/**
 * Seeding the Saudi reference geography into CORE.
 *
 * Reference data is written through the geography service, not by inserting
 * rows: the service applies the same validation, audit entries and transaction
 * boundary an administrative caller gets, so a seeded region is indistinguishable
 * from one added by hand. The operation is idempotent — `addRegion` answers a
 * known `(country_code, code)` with the stored row — which is what makes it safe
 * to run on every deployment instead of once by hand.
 */
import type { Country, Region } from "./domain.js";
import {
  SAUDI_GEOGRAPHY,
  registryProblems,
  type GeographyRegistry,
} from "./sa-registry.js";
import type { GeographyService } from "./service.js";

export interface SeedResult {
  country: Country;
  regions: readonly Region[];
  /** Region codes this run created, in registry order. */
  created: readonly string[];
  /** Region codes that already existed, in registry order. */
  existing: readonly string[];
}

/**
 * Writes the registry's country and regions, creating only what is missing.
 * Cities, districts and service areas are not seeded because the registry
 * deliberately carries none; they need a licensed source with coordinates.
 */
export async function seedSaudiGeography(
  geography: GeographyService,
  correlationId: string,
  registry: GeographyRegistry = SAUDI_GEOGRAPHY,
): Promise<SeedResult> {
  const problems = registryProblems(registry);
  if (problems.length > 0) {
    throw new Error(`refusing to seed an inconsistent registry: ${problems.join("; ")}`);
  }
  const country = await geography.registerCountry({
    country_code: registry.country.country_code,
    name: registry.country.name_ar,
    default_currency: registry.country.default_currency,
    correlation_id: correlationId,
  });
  const before = new Set(
    (await geography.regions(registry.country.country_code)).map((region) => region.code),
  );
  for (const record of registry.regions) {
    await geography.addRegion({
      country_code: registry.country.country_code,
      code: record.code,
      name: record.name_ar,
      correlation_id: correlationId,
    });
  }
  const regions = await geography.regions(registry.country.country_code);
  const created: string[] = [];
  const existing: string[] = [];
  for (const record of registry.regions) {
    (before.has(record.code) ? existing : created).push(record.code);
  }
  return { country, regions, created, existing };
}
