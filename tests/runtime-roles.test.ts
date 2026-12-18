/**
 * The roles the network-facing processes use cannot switch off the append-only
 * guards (audit F-17, measured 2026-12-16).
 *
 * Before `deploy/postgres/initdb/10-core-roles.sql`, `deploy/compose.yaml` gave
 * the API and the relay the postgres image's POSTGRES_USER — a SUPERUSER. On
 * PostgreSQL 18.7 that role deleted an `audit_entry` row after
 * `SET LOCAL session_replication_role = replica`, and after
 * `ALTER TABLE audit_entry DISABLE TRIGGER audit_entry_no_mutation`. The table
 * owner could do the second as well. So:
 *
 *   - `wasla_core_app` (API, relay) is not a superuser and owns nothing: every
 *     bypass below is refused, while the reads and writes CORE makes still work;
 *   - `wasla_core_owner` (the migration job) is not a superuser, so
 *     `session_replication_role` is refused to it. It can still disable its
 *     own triggers — PostgreSQL's owner boundary — and this file asserts that
 *     too, so nobody reads this suite as proof that the owner is contained;
 *   - on a host that was migrated as the superuser, the script hands every CORE
 *     object to `wasla_core_owner`.
 *
 * A database of its own, migrated as the superuser first (the existing-host
 * path), then the script, then `db-migrate up` again as the owner. Skipped
 * when DATABASE_URL is absent, like the other schema suites.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const DATABASE_URL = process.env["DATABASE_URL"];
const ROOT = new URL("..", import.meta.url).pathname;
const ROLES_SQL = readFileSync(new URL("../deploy/postgres/initdb/10-core-roles.sql", import.meta.url), "utf8")
  // psql meta-commands are not SQL; the file is otherwise plain statements.
  .split("\n")
  .filter((line) => !line.startsWith("\\"))
  .join("\n");

interface Client {
  connect(): Promise<void>;
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
  end(): Promise<void>;
}

let admin: Client;
let owner: Client;
let app: Client;
let ownerUrl: string;
let appPassword: string;
let databaseName: string;

async function connect(url: string): Promise<Client> {
  const pg = await import("pg");
  const client = new pg.default.Client({ connectionString: url }) as unknown as Client;
  await client.connect();
  return client;
}

/** Runs `sql` in a transaction that is always rolled back; the error message, or null. */
async function refusal(client: Client, sql: string): Promise<string | null> {
  await client.query("begin");
  try {
    await client.query(sql);
    return null;
  } catch (error) {
    return (error as Error).message;
  } finally {
    await client.query("rollback");
  }
}

const AUDIT_ID = "0f17a0e0-0000-4000-8000-000000000017";

describe.skipIf(!DATABASE_URL)("runtime and migration roles (F-17)", () => {
  beforeAll(async () => {
    const base = new URL(DATABASE_URL as string);
    databaseName = `${base.pathname.replace(/^\//, "") || "postgres"}_runtime_roles`;
    const server = await connect(DATABASE_URL as string);
    try {
      await server.query(`drop database if exists ${databaseName}`);
      await server.query(`create database ${databaseName}`);
    } finally {
      await server.end();
    }
    const adminUrl = new URL(base);
    adminUrl.pathname = `/${databaseName}`;
    // The existing-host path: migrated as the superuser before the roles existed.
    await promisify(execFile)("node", ["scripts/db-migrate.mjs", "up"], {
      env: { ...process.env, DATABASE_URL: adminUrl.toString() },
      cwd: ROOT,
    });
    admin = await connect(adminUrl.toString());
    await admin.query(ROLES_SQL);
    // What 20-core-role-passwords.sh does on a real host, with throwaway values.
    const ownerPassword = randomBytes(18).toString("hex");
    appPassword = randomBytes(18).toString("hex");
    await admin.query(`alter role wasla_core_owner login password '${ownerPassword}'`);
    await admin.query(`alter role wasla_core_app login password '${appPassword}'`);
    await admin.query(
      `insert into audit_entry (audit_id, actor_type, action, entity_type, entity_id, correlation_id)
       values ($1, 'system', 'f17.probe', 'probe', 'f17', 'f17-runtime-roles') on conflict do nothing`,
      [AUDIT_ID],
    );
    const asRole = (user: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = user;
      url.password = password;
      return url.toString();
    };
    ownerUrl = asRole("wasla_core_owner", ownerPassword);
    owner = await connect(ownerUrl);
    app = await connect(asRole("wasla_core_app", appPassword));
  }, 120_000);

  afterAll(async () => {
    await app?.end();
    await owner?.end();
    await admin?.end();
    const server = await connect(DATABASE_URL as string);
    try {
      await server.query(`drop database if exists ${databaseName}`);
    } finally {
      await server.end();
    }
  });

  it("neither role is a superuser, and neither bypasses RLS (RLS batch 1, 0035)", async () => {
    const { rows } = await admin.query(
      `select rolname, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication
         from pg_roles where rolname in ('wasla_core_owner', 'wasla_core_app') order by rolname`,
    );
    expect(rows).toEqual([
      { rolname: "wasla_core_app", rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false },
      { rolname: "wasla_core_owner", rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false },
    ]);
  });

  it("hands every CORE table, function and the schema to the owner on a host migrated as the superuser", async () => {
    const { rows } = await admin.query(
      `select count(*)::int as n from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind in ('r', 'p', 'S', 'v', 'm')
          and pg_get_userbyid(c.relowner) <> 'wasla_core_owner'`,
    );
    expect(rows[0]?.["n"]).toBe(0);
    const functions = await admin.query(
      `select count(*)::int as n from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and pg_get_userbyid(p.proowner) <> 'wasla_core_owner'
          -- extension members (pgcrypto, ...) belong to their extension
          and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')`,
    );
    expect(functions.rows[0]?.["n"]).toBe(0);
    const guards = await admin.query(
      "select pg_get_userbyid(proowner) as owner from pg_proc where proname = 'audit_entry_is_append_only'",
    );
    expect(guards.rows[0]?.["owner"]).toBe("wasla_core_owner");
    const schema = await admin.query(
      "select pg_get_userbyid(nspowner) as owner from pg_namespace where nspname = 'public'",
    );
    expect(schema.rows[0]?.["owner"]).toBe("wasla_core_owner");
    const tables = await admin.query(
      "select count(*)::int as n from pg_tables where schemaname = 'public'",
    );
    expect(tables.rows[0]?.["n"]).toBeGreaterThan(30);
  });

  it("the runtime role reads and appends, so the API still works", async () => {
    const read = await app.query("select count(*)::int as n from audit_entry where audit_id = $1", [AUDIT_ID]);
    expect(read.rows[0]?.["n"]).toBe(1);
    expect(
      await refusal(
        app,
        `insert into audit_entry (audit_id, actor_type, action, entity_type, entity_id, correlation_id)
         values (gen_random_uuid(), 'system', 'f17.app', 'probe', 'f17', 'f17-runtime-roles')`,
      ),
    ).toBeNull();
    const migrations = await app.query("select count(*)::int as n from schema_migrations");
    expect(migrations.rows[0]?.["n"]).toBeGreaterThan(0);
  });

  const APP_REFUSED: ReadonlyArray<[string, string, RegExp]> = [
    ["DELETE (row guard)", `delete from audit_entry where audit_id = '${AUDIT_ID}'`, /append-only/],
    ["UPDATE (row guard)", `update audit_entry set action = 'x' where audit_id = '${AUDIT_ID}'`, /append-only/],
    ["TRUNCATE", "truncate audit_entry", /permission denied/],
    ["TRUNCATE ... CASCADE", "truncate ledger_transaction cascade", /permission denied/],
    ["DISABLE TRIGGER", "alter table audit_entry disable trigger audit_entry_no_mutation", /must be owner/],
    ["DISABLE TRIGGER ALL", "alter table audit_entry disable trigger all", /must be owner/],
    ["DROP TRIGGER", "drop trigger audit_entry_no_mutation on audit_entry", /must be owner/],
    [
      "replace the guard function",
      "create or replace function audit_entry_is_append_only() returns trigger language plpgsql as $f$ begin return old; end $f$",
      /must be owner|permission denied/,
    ],
    ["SET session_replication_role", "set local session_replication_role = replica", /permission denied/],
    ["DROP TABLE", "drop table audit_entry cascade", /must be owner/],
    ["RENAME TABLE", "alter table audit_entry rename to audit_entry_old", /must be owner/],
    ["CREATE TABLE in the schema", "create table f17_shadow (id int)", /permission denied/],
    ["CREATE ROLE", "create role f17_escalate superuser", /permission denied/],
    ["INSERT into the migration ledger", "insert into schema_migrations (version) values ('9999_forged')", /permission denied/],
    ["DELETE from the migration ledger", "delete from schema_migrations", /permission denied/],
    ["UPDATE the migration ledger", "update schema_migrations set applied_at = now()", /permission denied/],
  ];

  for (const [label, sql, refused] of APP_REFUSED) {
    it(`the runtime role is refused: ${label}`, async () => {
      expect(await refusal(app, sql)).toMatch(refused);
      const still = await admin.query("select count(*)::int as n from audit_entry where audit_id = $1", [AUDIT_ID]);
      expect(still.rows[0]?.["n"]).toBe(1);
    });
  }

  it("the migration owner cannot use session_replication_role", async () => {
    expect(await refusal(owner, "set local session_replication_role = replica")).toMatch(/permission denied/);
  });

  it("the migration owner CAN still disable its own triggers (the residual owner boundary, documented)", async () => {
    // Not a pass condition for safety: a record of the boundary PostgreSQL draws,
    // so this file is never cited as containing the owner.
    expect(
      await refusal(
        owner,
        `alter table audit_entry disable trigger audit_entry_no_mutation;
         delete from audit_entry where audit_id = '${AUDIT_ID}'`,
      ),
    ).toBeNull();
  });

  it("a table the owner creates later is usable by the runtime role without its own GRANT", async () => {
    await owner.query("create table if not exists f17_later (id int primary key)");
    try {
      expect(await refusal(app, "insert into f17_later (id) values (1)")).toBeNull();
      expect(await refusal(app, "truncate f17_later")).toMatch(/permission denied/);
    } finally {
      await owner.query("drop table if exists f17_later");
    }
  });

  it("on a fresh host (roles first, then migrate as the owner) the runtime role cannot write the migration ledger", async () => {
    const fresh = `${databaseName}_fresh`;
    const server = await connect(DATABASE_URL as string);
    try {
      await server.query(`drop database if exists ${fresh}`);
      await server.query(`create database ${fresh}`);
    } finally {
      await server.end();
    }
    const at = (base: string) => {
      const url = new URL(base);
      url.pathname = `/${fresh}`;
      return url.toString();
    };
    const freshAdmin = await connect(at(DATABASE_URL as string));
    let freshApp: Client | undefined;
    try {
      // What the postgres image does: 10-core-roles.sql on the empty database.
      await freshAdmin.query(ROLES_SQL);
      await promisify(execFile)("node", ["scripts/db-migrate.mjs", "up"], {
        env: { ...process.env, DATABASE_URL: at(ownerUrl) },
        cwd: ROOT,
      });
      const appUrl = new URL(at(ownerUrl));
      appUrl.username = "wasla_core_app";
      appUrl.password = appPassword;
      freshApp = await connect(appUrl.toString());
      const read = await freshApp.query("select count(*)::int as n from schema_migrations");
      expect(read.rows[0]?.["n"]).toBeGreaterThan(0);
      expect(await refusal(freshApp, "insert into schema_migrations (version) values ('9999_forged')")).toMatch(/permission denied/);
      expect(await refusal(freshApp, "delete from schema_migrations")).toMatch(/permission denied/);
      // And the runtime role still writes CORE's own tables there.
      expect(
        await refusal(
          freshApp,
          `insert into audit_entry (audit_id, actor_type, action, entity_type, entity_id, correlation_id)
           values (gen_random_uuid(), 'system', 'f17.fresh', 'probe', 'f17', 'f17-runtime-roles')`,
        ),
      ).toBeNull();
    } finally {
      await freshApp?.end();
      await freshAdmin.end();
      const cleanup = await connect(DATABASE_URL as string);
      try {
        await cleanup.query(`drop database if exists ${fresh}`);
      } finally {
        await cleanup.end();
      }
    }
  }, 120_000);

  it("refuses to run on a database migrated short of 0035 (RLS batch 1 order, review on #171)", async () => {
    const early = `${databaseName}_before_0035`;
    const server = await connect(DATABASE_URL as string);
    try {
      await server.query(`drop database if exists ${early}`);
      await server.query(`create database ${early}`);
    } finally {
      await server.end();
    }
    const url = new URL(DATABASE_URL as string);
    url.pathname = `/${early}`;
    const earlyAdmin = await connect(url.toString());
    try {
      // The ledger of a host migrated to 0034: what an existing host has before `migrate`.
      await earlyAdmin.query("create table schema_migrations (version text primary key)");
      await earlyAdmin.query("insert into schema_migrations (version) values ('0034_account_link_basis_erasure')");
      await expect(earlyAdmin.query(ROLES_SQL)).rejects.toThrow(/not to 0035_rls_principal_batch1/);
      // Once 0035 is recorded the same file runs.
      await earlyAdmin.query("insert into schema_migrations (version) values ('0035_rls_principal_batch1')");
      await expect(earlyAdmin.query(ROLES_SQL)).resolves.toBeDefined();
    } finally {
      await earlyAdmin.end();
      const cleanup = await connect(DATABASE_URL as string);
      try {
        await cleanup.query(`drop database if exists ${early}`);
      } finally {
        await cleanup.end();
      }
    }
  }, 120_000);

  it("the owner can apply migrations after the hand-over", async () => {
    const { stdout } = await promisify(execFile)("node", ["scripts/db-migrate.mjs", "status"], {
      env: { ...process.env, DATABASE_URL: ownerUrl },
      cwd: ROOT,
    });
    expect(stdout).not.toMatch(/pending/i);
    await promisify(execFile)("node", ["scripts/db-migrate.mjs", "up"], {
      env: { ...process.env, DATABASE_URL: ownerUrl },
      cwd: ROOT,
    });
  });
});

describe("compose wires each process to its role (F-17)", () => {
  const compose = readFileSync(new URL("../deploy/compose.yaml", import.meta.url), "utf8");
  const urls = [...compose.matchAll(/DATABASE_URL:\s*postgresql:\/\/([^:]+):/g)].map((m) => m[1]);

  it("no CORE process connects as the image's bootstrap superuser", () => {
    expect(urls.length).toBeGreaterThanOrEqual(2);
    for (const user of urls) expect(user).not.toMatch(/CORE_DB_USER|^postgres$|^wasla_core$/);
  });

  it("the shared environment (API, relay) is the runtime role and only migrate is the owner", () => {
    expect(compose).toMatch(/&core-env[\s\S]*?DATABASE_URL:\s*postgresql:\/\/wasla_core_app:/);
    const migrate = compose.slice(compose.indexOf("\n  migrate:"), compose.indexOf("\n  api:"));
    expect(migrate).toMatch(/DATABASE_URL:\s*postgresql:\/\/wasla_core_owner:/);
    expect(urls.filter((u) => u === "wasla_core_owner")).toHaveLength(1);
  });

  it("the role script is mounted where the postgres image runs it", () => {
    expect(compose).toContain("./postgres/initdb:/docker-entrypoint-initdb.d:ro");
  });
});
