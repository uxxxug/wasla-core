/**
 * Append-only tables refuse TRUNCATE (migration 0033, audit finding F-17c).
 *
 * TRUNCATE fires no row trigger, so before 0033 one statement emptied
 * `audit_entry` or `ledger_entry` while their no-mutation triggers stayed
 * silent. Two gates:
 *
 *   - every guarded table refuses `TRUNCATE` and `TRUNCATE ... CASCADE`, in
 *     Postgres' words, and the rows survive;
 *   - every table the catalog guards against row DELETE also has a TRUNCATE
 *     guard, so a later migration that adds an append-only table without one
 *     fails here instead of reopening the hole.
 *
 * Skipped when DATABASE_URL is absent, like the other schema suites:
 *   DATABASE_URL=postgres://... node scripts/db-migrate.mjs up
 *   DATABASE_URL=postgres://... npx vitest run tests/truncate-guard.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const DATABASE_URL = process.env["DATABASE_URL"];

const GUARDED = [
  "audit_entry",
  "ledger_entry",
  "finance_account",
  "finance_journal",
  "finance_journal_line",
  "finance_document",
  "finance_provider_event",
  "plan_grant",
  "reputation_signal",
  "usage_record",
  "account_link",
  "account_link_review_case",
] as const;

interface Client {
  connect(): Promise<void>;
  query(sql: string): Promise<{ rows: Record<string, unknown>[] }>;
  end(): Promise<void>;
}

let client: Client;

async function refusal(sql: string): Promise<string | null> {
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

describe.skipIf(!DATABASE_URL)("append-only tables refuse TRUNCATE (0033)", () => {
  beforeAll(async () => {
    // A database of its own, migrated from scratch: the worker databases
    // disable the TRUNCATE guards so the other suites can reset state
    // (tests/support/worker-database.ts), and this suite must see the schema
    // exactly as `db-migrate up` leaves it.
    const pg = await import("pg");
    const url = new URL(DATABASE_URL as string);
    const name = `${url.pathname.replace(/^\//, "") || "postgres"}_truncate_guard`;
    const admin = new pg.default.Client({ connectionString: DATABASE_URL }) as unknown as Client;
    await admin.connect();
    try {
      await admin.query(`drop database if exists ${name}`);
      await admin.query(`create database ${name}`);
    } finally {
      await admin.end();
    }
    url.pathname = `/${name}`;
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    await promisify(execFile)("node", ["scripts/db-migrate.mjs", "up"], {
      env: { ...process.env, DATABASE_URL: url.toString() },
      cwd: new URL("..", import.meta.url).pathname,
    });
    client = new pg.default.Client({ connectionString: url.toString() }) as unknown as Client;
    await client.connect();
  }, 120_000);

  afterAll(async () => {
    await client?.end();
  });

  for (const table of GUARDED) {
    it(`${table}: TRUNCATE is refused`, async () => {
      // A table that other tables reference is refused by Postgres' foreign-key
      // check before any trigger fires; CASCADE below is what reaches the guard.
      expect(await refusal(`truncate ${table}`)).toMatch(
        new RegExp(
          `^(${table} is append-only and cannot be truncated|cannot truncate a table referenced in a foreign key constraint)$`,
        ),
      );
    });

    it(`${table}: TRUNCATE ... CASCADE is refused`, async () => {
      // CASCADE reaches the guarded table either directly or through a parent;
      // either way some guard in the set must refuse it.
      expect(await refusal(`truncate ${table} cascade`)).toMatch(
        /is append-only and cannot be truncated$/,
      );
    });
  }

  it("keeps the rows: a refused TRUNCATE removes nothing", async () => {
    const before = await client.query("select count(*)::int as n from audit_entry");
    await refusal("truncate audit_entry");
    const after = await client.query("select count(*)::int as n from audit_entry");
    expect(after.rows[0]?.["n"]).toBe(before.rows[0]?.["n"]);
  });

  it("guards TRUNCATE on every table whose row DELETE is guarded", async () => {
    // tgtype bits: 1 = row, 8 = delete, 32 = truncate.
    const rows = await client.query(
      `select c.relname,
              bool_or(t.tgtype & 1 = 1 and t.tgtype & 8 = 8) as row_delete_guard,
              bool_or(t.tgtype & 32 = 32) as truncate_guard
         from pg_trigger t
         join pg_class c on c.oid = t.tgrelid
        where not t.tgisinternal and c.relnamespace = current_schema()::regnamespace
        group by c.relname`,
    );
    const unguarded = rows.rows
      .filter((row) => row["row_delete_guard"] === true && row["truncate_guard"] !== true)
      .map((row) => String(row["relname"]))
      .sort();
    expect(
      unguarded,
      "a table refuses row DELETE but not TRUNCATE, so one statement still empties it",
    ).toEqual([]);
    const guarded = rows.rows
      .filter((row) => row["truncate_guard"] === true)
      .map((row) => String(row["relname"]))
      .sort();
    expect(guarded).toEqual([...GUARDED].sort());
  });

  it("leaves every guard enabled after migration", async () => {
    const rows = await client.query(
      `select t.tgname, t.tgenabled from pg_trigger t where t.tgname like '%\\_no\\_truncate'`,
    );
    expect(rows.rows).toHaveLength(GUARDED.length);
    expect(rows.rows.filter((row) => row["tgenabled"] !== "O")).toEqual([]);
  });

  it("pins the guard function's search_path", async () => {
    const rows = await client.query(
      `select proconfig from pg_proc where proname = 'refuse_truncate'`,
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]?.["proconfig"]).toEqual(["search_path=pg_catalog"]);
  });
});
