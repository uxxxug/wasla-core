/**
 * Creates (or resolves) an organization an environment needs before its first
 * credential can be provisioned.
 *
 *   DATABASE_URL=… node dist/platform/bootstrap/organization-main.js \
 *     --key platform --name "Wasla Platform" --country SA
 *
 * `bootstrap:credential` deliberately invents no tenant, which left a fresh
 * environment with no way to obtain one: `POST /v1/organizations` needs a
 * `platform_admin`, and a `platform_admin` needs an organization. Measured on
 * 2026-12-04 while bringing up an independent CORE: the only path was a
 * hand-written INSERT that bypassed the audit trail. This is that step, through
 * `OrganizationService.create`, so it is audited like any other creation.
 *
 * Same security argument as the credential command: it requires CORE's own
 * `DATABASE_URL`, which already grants every write this performs.
 *
 * Idempotent on `--key`: it is stored as `(source_system = 'bootstrap',
 * legacy_id = key)`, which migration 0001 makes unique, so re-running resolves
 * the same organization instead of creating a second tenant.
 */
import { Pool } from "pg";
import { createCoreApp } from "../../app.js";
import { systemClock } from "../clock.js";
import { postgresPersistence } from "../persistence/backends.js";

function arg(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  return value === undefined || value.startsWith("--") ? undefined : value;
}

async function main(argv: readonly string[]): Promise<number> {
  const key = arg(argv, "key");
  const name = arg(argv, "name");
  const country = arg(argv, "country")?.toUpperCase();
  if (!key || !name || !country || !/^[A-Z]{2}$/.test(country)) {
    process.stderr.write("usage: --key <stable-key> --name <name> --country <ISO-3166 alpha-2>\n");
    return 64;
  }
  const databaseUrl = process.env["DATABASE_URL"];
  if (!databaseUrl) {
    process.stderr.write("DATABASE_URL is required\n");
    return 64;
  }
  const pool = new Pool({ connectionString: databaseUrl, application_name: "wasla-core-bootstrap" });
  try {
    const existing = await pool.query<{ organization_id: string }>(
      "SELECT organization_id FROM organization WHERE source_system = 'bootstrap' AND legacy_id = $1",
      [key],
    );
    if (existing.rows[0]) {
      process.stdout.write(
        `${JSON.stringify({ organization_id: existing.rows[0].organization_id, created: false })}\n`,
      );
      return 0;
    }
    const app = createCoreApp({ clock: systemClock, persistence: postgresPersistence(pool, systemClock) });
    const organization = await app.organization.create({
      name,
      country_code: country,
      source_system: "bootstrap",
      legacy_id: key,
      correlation_id: `bootstrap-organization-${key}`,
    });
    process.stdout.write(
      `${JSON.stringify({ organization_id: organization.organization_id, created: true })}\n`,
    );
    return 0;
  } finally {
    await pool.end();
  }
}

main(process.argv.slice(2))
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
