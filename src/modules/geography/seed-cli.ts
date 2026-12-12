/**
 * Operator command that writes the Saudi reference geography into CORE.
 *
 * It is a CLI rather than a route for the same reason `bootstrap:credential` is:
 * writing reference data needs database access, which is strictly more than the
 * ability to send a request, and anybody who can run it already has that. An
 * HTTP route for seeding would be a permanent write surface whose whole purpose
 * is a one-off, idempotent import.
 *
 * Two refusals are deliberate:
 *
 * - the in-memory backend is refused, because a seed that vanishes with the
 *   process would report success and prove nothing;
 * - an inconsistent registry is refused before anything is written, so a bad
 *   snapshot cannot leave half the regions behind.
 *
 * Re-running the command is safe: regions already present are reported as
 * `existing` and left untouched.
 *
 * Usage:
 *
 *   DATABASE_URL=… npm run geography:seed
 */
import { randomUUID } from "node:crypto";
import { createCoreApp } from "../../app.js";
import { systemClock } from "../../platform/clock.js";
import { openPersistence, type OpenedPersistence } from "../../platform/runtime/persistence.js";
import type { Persistence } from "../../platform/persistence/backends.js";
import { SAUDI_GEOGRAPHY } from "./sa-registry.js";
import { seedSaudiGeography, type SeedResult } from "./sa-seed.js";

export const USAGE = `Usage:
  DATABASE_URL=... npm run geography:seed

Writes the Saudi administrative regions from the shipped registry. Safe to
re-run: existing regions are reported and left untouched.`;

/** A usage error, thrown rather than exited on — see `replay/cli.ts` for why. */
export class CliUsageError extends Error {
  readonly exitCode = 2;
}

export interface SeedCliReport {
  registry: string;
  provenance: { source: string; edition: string };
  country_code: string;
  created: readonly string[];
  existing: readonly string[];
  regions: number;
}

/** Seeds through an already-open persistence bundle; the entry owns the pool. */
export async function seedInto(
  persistence: Persistence,
  write: (line: string) => void,
): Promise<SeedCliReport> {
  const app = createCoreApp({ clock: systemClock, persistence });
  const result: SeedResult = await seedSaudiGeography(
    app.geography,
    `geography-seed-${randomUUID()}`,
  );
  const report: SeedCliReport = {
    registry: SAUDI_GEOGRAPHY.version,
    provenance: {
      source: SAUDI_GEOGRAPHY.provenance.source,
      edition: SAUDI_GEOGRAPHY.provenance.edition,
    },
    country_code: result.country.country_code,
    created: result.created,
    existing: result.existing,
    regions: result.regions.length,
  };
  write(JSON.stringify({ level: "info", component: "geography-seed", ...report }));
  return report;
}

export interface SeedCliDeps {
  env?: NodeJS.ProcessEnv;
  /** Overridden in tests to avoid opening a pool. */
  open?: (env: NodeJS.ProcessEnv) => OpenedPersistence;
  write?: (line: string) => void;
}

export async function main(argv: readonly string[], deps: SeedCliDeps = {}): Promise<number> {
  const write = deps.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  if (argv.length > 0) {
    throw new CliUsageError(`unexpected argument: ${argv[0] ?? ""}\n\n${USAGE}`);
  }
  const env = deps.env ?? process.env;
  const open = deps.open ?? ((source: NodeJS.ProcessEnv) => openPersistence(source, "seed"));
  const opened = open(env);
  try {
    if (opened.persistence.kind !== "postgres") {
      throw new CliUsageError(
        "refusing to seed the in-memory backend: the rows would vanish with the process. Set DATABASE_URL.",
      );
    }
    await seedInto(opened.persistence, write);
    return 0;
  } finally {
    await opened.close();
  }
}
