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
 * - a dataset marked `test_only` is refused: fixtures are fictional and must
 *   never reach a real database through the operator path.
 *
 * Re-running is safe: rows are created, `null` columns filled, and a stored
 * value that differs from the dataset is drift — the import is refused, the
 * JSON report lists every difference, and the command exits 3. Every run that
 * reaches storage is recorded in `geography_import` with its provenance.
 *
 * Usage:
 *
 *   DATABASE_URL=… npm run geography:seed [-- --dry-run] [-- --dataset file.json]
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createCoreApp } from "../../app.js";
import { systemClock } from "../../platform/clock.js";
import { openPersistence, type OpenedPersistence } from "../../platform/runtime/persistence.js";
import type { Persistence } from "../../platform/persistence/backends.js";
import type { GeographyDataset } from "./dataset.js";
import { registryDataset } from "./sa-seed.js";
import type { ImportReport } from "./service.js";

export const USAGE = `Usage:
  DATABASE_URL=... npm run geography:seed -- [--dry-run] [--dataset <file.json>]

Without --dataset, imports the Saudi administrative regions from the shipped
registry (ISO 3166-2:SA, Arabic and English names). With --dataset, imports a
wasla.geography.dataset.v1 file. Creates missing rows and fills empty columns;
never changes a stored value. Exit codes: 0 applied or unchanged, 3 refused
because stored data differs (see the drift report), 2 usage, 1 failure.`;

/** Exit code of a refused (drifted) import. */
export const EXIT_REFUSED = 3;

/** A usage error, thrown rather than exited on — see `replay/cli.ts` for why. */
export class CliUsageError extends Error {
  readonly exitCode = 2;
}

export interface SeedOptions {
  dry_run: boolean;
  dataset_path: string | null;
}

export function parseArgs(argv: readonly string[]): SeedOptions {
  const options: SeedOptions = { dry_run: false, dataset_path: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") options.dry_run = true;
    else if (arg === "--dataset") {
      const path = argv[i + 1];
      if (path === undefined || path.startsWith("--")) throw new CliUsageError(`--dataset needs a file\n\n${USAGE}`);
      options.dataset_path = path;
      i += 1;
    } else throw new CliUsageError(`unexpected argument: ${arg ?? ""}\n\n${USAGE}`);
  }
  return options;
}

export function loadDataset(path: string): GeographyDataset {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new CliUsageError(`cannot read dataset ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CliUsageError(`dataset ${path} is not a JSON object`);
  }
  return parsed as GeographyDataset;
}

/** Imports through an already-open persistence bundle; the entry owns the pool. */
export async function seedInto(
  persistence: Persistence,
  write: (line: string) => void,
  dataset: GeographyDataset = registryDataset(),
  options: { dry_run?: boolean } = {},
): Promise<ImportReport> {
  if (dataset.provenance?.test_only === true) {
    throw new CliUsageError("refusing a test_only dataset: fixtures are fictional and never imported by the operator path");
  }
  const app = createCoreApp({ clock: systemClock, persistence });
  const report = await app.geography.importDataset(dataset, {
    correlation_id: `geography-seed-${randomUUID()}`,
    ...(options.dry_run === true ? { dry_run: true } : {}),
  });
  write(
    JSON.stringify({
      level: report.outcome === "refused" ? "error" : "info",
      component: "geography-seed",
      provenance: {
        source: dataset.provenance.source,
        edition: dataset.provenance.edition,
        retrieved_on: dataset.provenance.retrieved_on,
        licence: dataset.provenance.licence,
      },
      ...report,
    }),
  );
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
  // Before the dataset or the database: asking what the command does needs
  // neither, which is what lets CI prove the command starts.
  if (argv.includes("--help") || argv.includes("-h")) {
    write(USAGE);
    return 0;
  }
  const options = parseArgs(argv);
  const dataset = options.dataset_path === null ? registryDataset() : loadDataset(options.dataset_path);
  const env = deps.env ?? process.env;
  const open = deps.open ?? ((source: NodeJS.ProcessEnv) => openPersistence(source, "seed"));
  const opened = open(env);
  try {
    if (opened.persistence.kind !== "postgres") {
      throw new CliUsageError(
        "refusing to seed the in-memory backend: the rows would vanish with the process. Set DATABASE_URL.",
      );
    }
    const report = await seedInto(opened.persistence, write, dataset, { dry_run: options.dry_run });
    return report.outcome === "refused" ? EXIT_REFUSED : 0;
  } finally {
    await opened.close();
  }
}
