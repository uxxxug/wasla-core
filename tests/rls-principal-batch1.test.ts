/**
 * RLS batch 1 (migration 0035): one principal cannot see, change or remove
 * another principal's rows, and the runtime role no longer bypasses RLS.
 *
 * Before 0035 every CORE table had RLS enabled with no policy, and
 * `wasla_core_app` was BYPASSRLS, so for the only role the API and the relay
 * connect as, no policy was ever evaluated. This file measures the state 0035
 * leaves behind, as that role:
 *
 *   - `idempotency_key` is FORCE ROW LEVEL SECURITY with one policy,
 *     `caller = current_setting('wasla.principal', true)`;
 *   - the setting is per transaction (`set_config(..., true)`, i.e. SET LOCAL)
 *     and does not survive into the next transaction on the same connection;
 *   - with no setting, nothing is visible (fail-closed);
 *   - a row naming another caller cannot be written, read, updated or deleted;
 *   - `PgRetryRecordStore`, the only CORE code on this table, works as the
 *     runtime role through `PrincipalQueryable`;
 *   - every other table with RLS has a policy (the transitional one), so taking
 *     BYPASSRLS away does not turn the API into a wall of empty results.
 *
 * The runtime role is entered with `SET ROLE` / `-c role=` on a superuser
 * connection rather than by logging in: login roles are cluster-wide, and
 * `tests/runtime-roles.test.ts` sets their passwords in the same pass. Row
 * security is decided by `current_user`, which `SET ROLE` changes, so what is
 * measured is the same. Skipped when DATABASE_URL is absent.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { systemClock } from "../src/platform/clock.js";
import { PgRetryRecordStore } from "../src/platform/http/pg-retry.js";
import { PRINCIPAL_SETTING, PrincipalQueryable } from "../src/platform/persistence/postgres.js";

const DATABASE_URL = process.env["DATABASE_URL"];
const ROOT = new URL("..", import.meta.url).pathname;

interface Client {
  connect(): Promise<void>;
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
  end(): Promise<void>;
}

const ALICE = "0035a11c-0000-4000-8000-00000000000a";
const BOB = "0035b0b0-0000-4000-8000-00000000000b";

let databaseUrl: string;
let databaseName: string;
let admin: Client;
let app: Client;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let appPool: any;

async function connect(url: string, options?: string): Promise<Client> {
  const pg = await import("pg");
  const client = new pg.default.Client({ connectionString: url, ...(options ? { options } : {}) }) as unknown as Client;
  await client.connect();
  return client;
}

/** Runs `work` as `principal` inside one transaction that is always rolled back. */
async function as<T>(client: Client, principal: string | null, work: () => Promise<T>): Promise<T> {
  await client.query("begin");
  try {
    if (principal !== null) await client.query("select set_config($1, $2, true)", [PRINCIPAL_SETTING, principal]);
    return await work();
  } finally {
    await client.query("rollback");
  }
}

/** The error message of `sql` as `principal`, or null when it succeeded. */
async function refusal(client: Client, principal: string, sql: string, params?: unknown[]): Promise<string | null> {
  return as(client, principal, async () => {
    try {
      await client.query(sql, params);
      return null;
    } catch (error) {
      return (error as Error).message;
    }
  });
}

const KEY = "rls-batch1-key";
const lookup = (caller: string) => ({ caller, key: KEY, method: "POST", scope: "/v1/probe" });

describe.skipIf(!DATABASE_URL)("RLS batch 1: idempotency_key is per principal (0035)", () => {
  beforeAll(async () => {
    const base = new URL(DATABASE_URL as string);
    databaseName = `${base.pathname.replace(/^\//, "") || "postgres"}_rls_batch1`;
    const server = await connect(DATABASE_URL as string);
    try {
      await server.query(`drop database if exists ${databaseName}`);
      await server.query(`create database ${databaseName}`);
      // Cluster-wide and shared with runtime-roles.test.ts: create only if
      // absent, tolerate the twin creating it at the same moment, and set the
      // one attribute this batch is about to the value 10-core-roles.sql sets.
      await server.query(`do $r$ begin
          if not exists (select 1 from pg_roles where rolname = 'wasla_core_app') then
            create role wasla_core_app nologin;
          end if;
        exception when duplicate_object or unique_violation then null;
        end $r$`);
      await server.query("alter role wasla_core_app nobypassrls");
    } finally {
      await server.end();
    }
    const url = new URL(base);
    url.pathname = `/${databaseName}`;
    databaseUrl = url.toString();
    await promisify(execFile)("node", ["scripts/db-migrate.mjs", "up"], {
      env: { ...process.env, DATABASE_URL: databaseUrl },
      cwd: ROOT,
    });
    admin = await connect(databaseUrl);
    // The DML 10-core-roles.sql grants, scoped to this database only.
    await admin.query("grant usage on schema public to wasla_core_app");
    await admin.query("grant select, insert, update, delete on all tables in schema public to wasla_core_app");
    await admin.query("grant usage, select on all sequences in schema public to wasla_core_app");
    app = await connect(databaseUrl, "-c role=wasla_core_app");
    const pg = await import("pg");
    appPool = new pg.default.Pool({ connectionString: databaseUrl, options: "-c role=wasla_core_app", max: 2 });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await app?.end();
    await admin?.end();
    const server = await connect(DATABASE_URL as string);
    try {
      await server.query(`drop database if exists ${databaseName}`);
    } finally {
      await server.end();
    }
  });

  it("the runtime role does not bypass RLS, and the probe connection really is that role", async () => {
    const role = await admin.query("select rolbypassrls from pg_roles where rolname = 'wasla_core_app'");
    expect(role.rows[0]?.["rolbypassrls"]).toBe(false);
    const who = await app.query("select current_user as u");
    expect(who.rows[0]?.["u"]).toBe("wasla_core_app");
  });

  it("idempotency_key is FORCE ROW LEVEL SECURITY with exactly the one principal policy", async () => {
    const table = await admin.query(
      "select relrowsecurity, relforcerowsecurity from pg_class where oid = 'public.idempotency_key'::regclass",
    );
    expect(table.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    const policies = await admin.query(
      `select polname, polcmd, pg_get_expr(polqual, polrelid) as using_expr, pg_get_expr(polwithcheck, polrelid) as check_expr
         from pg_policy where polrelid = 'public.idempotency_key'::regclass`,
    );
    expect(policies.rows).toHaveLength(1);
    expect(policies.rows[0]?.["polname"]).toBe("idempotency_key_own_caller");
    expect(policies.rows[0]?.["polcmd"]).toBe("*");
    expect(String(policies.rows[0]?.["using_expr"])).toContain("current_setting('wasla.principal'::text, true)");
    expect(String(policies.rows[0]?.["check_expr"])).toContain("current_setting('wasla.principal'::text, true)");
  });

  it("every table with RLS enabled has a policy, so the runtime role is not left facing deny-all", async () => {
    const bare = await admin.query(
      `select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind in ('r', 'p') and c.relrowsecurity
          and not exists (select 1 from pg_policy p where p.polrelid = c.oid)
        order by 1`,
    );
    expect(bare.rows.map((r) => r["relname"])).toEqual([]);
    const transitional = await admin.query(
      `select count(*)::int as n,
              count(*) filter (where c.relname = 'idempotency_key')::int as batch1
         from pg_policy p join pg_class c on c.oid = p.polrelid
        where p.polname = 'wasla_core_app_transitional'`,
    );
    expect(transitional.rows[0]?.["batch1"]).toBe(0);
    // Exact, so a migration that adds or drops a transitional policy is a
    // reviewed change (review on #171): 47 after batch 1, then 46, ...
    expect(transitional.rows[0]?.["n"]).toBe(47);
  });

  it("PgRetryRecordStore claims as the runtime role, one record per principal", async () => {
    const store = new PgRetryRecordStore(appPool, systemClock);
    const a = await store.claim({ ...lookup(ALICE), request_fingerprint: "fp-a" });
    const b = await store.claim({ ...lookup(BOB), request_fingerprint: "fp-b" });
    expect(a.outcome).toBe("claimed");
    expect(b.outcome).toBe("claimed");
    const all = await admin.query("select caller from idempotency_key where key = $1 order by caller", [KEY]);
    expect(all.rows.map((r) => r["caller"])).toEqual([ALICE, BOB].sort());
    const mine = await store.find(lookup(ALICE));
    expect(mine?.caller).toBe(ALICE);
    expect(mine?.request_fingerprint).toBe("fp-a");
  });

  it("a principal sees only its own rows, and nothing at all with no principal set", async () => {
    const seen = (principal: string | null) =>
      as(app, principal, async () =>
        (await app.query("select caller from idempotency_key where key = $1", [KEY])).rows.map((r) => r["caller"]),
      );
    expect(await seen(ALICE)).toEqual([ALICE]);
    expect(await seen(BOB)).toEqual([BOB]);
    expect(await seen(null)).toEqual([]);
    expect(await seen("anonymous")).toEqual([]);
    // Without the `where caller =` the store always adds: the policy alone decides.
    const explicit = await as(app, ALICE, async () =>
      (await app.query("select count(*)::int as n from idempotency_key where caller = $1", [BOB])).rows[0]?.["n"],
    );
    expect(explicit).toBe(0);
  });

  it("a principal cannot update or delete another principal's row", async () => {
    const updated = await as(app, ALICE, async () =>
      (await app.query("update idempotency_key set request_fingerprint = 'stolen' where caller = $1", [BOB])).rowCount,
    );
    expect(updated).toBe(0);
    const deleted = await as(app, ALICE, async () =>
      (await app.query("delete from idempotency_key where caller = $1", [BOB])).rowCount,
    );
    expect(deleted).toBe(0);
    const bob = await admin.query("select request_fingerprint from idempotency_key where caller = $1 and key = $2", [BOB, KEY]);
    expect(bob.rows[0]?.["request_fingerprint"]).toBe("fp-b");
  });

  it("a principal cannot write a row that names another principal, nor hand its own row to one", async () => {
    expect(
      await refusal(
        app,
        ALICE,
        `insert into idempotency_key (caller, key, method, scope, request_fingerprint, state, claim_token, claimed_at, created_at, expires_at)
         values ($1, 'forged', 'POST', '/v1/probe', 'fp', 'claimed', gen_random_uuid(), now(), now(), now() + interval '1 hour')`,
        [BOB],
      ),
    ).toMatch(/row-level security/);
    expect(
      await refusal(app, ALICE, "update idempotency_key set caller = $1 where caller = $2", [BOB, ALICE]),
    ).toMatch(/row-level security/);
  });

  it("through the store: another principal's token releases and completes nothing", async () => {
    const store = new PgRetryRecordStore(appPool, systemClock);
    const bobToken = (await admin.query("select claim_token from idempotency_key where caller = $1 and key = $2", [BOB, KEY]))
      .rows[0]?.["claim_token"] as string;
    // Alice presents Bob's key and Bob's token under her own name: no row is hers.
    expect(await store.release({ ...lookup(ALICE), claim_token: bobToken })).toBe(false);
    expect(
      await store.complete({ ...lookup(ALICE), claim_token: bobToken, response_status: 200, response_body: { stolen: true } }),
    ).toBe(false);
    const bob = await admin.query("select state from idempotency_key where caller = $1 and key = $2", [BOB, KEY]);
    expect(bob.rows[0]?.["state"]).toBe("claimed");
  });

  it("the setting is SET LOCAL: it does not survive into the next transaction on the same connection", async () => {
    await app.query("begin");
    await app.query("select set_config($1, $2, true)", [PRINCIPAL_SETTING, ALICE]);
    await app.query("commit");
    const after = await app.query("select coalesce(current_setting($1, true), '') as v", [PRINCIPAL_SETTING]);
    expect(after.rows[0]?.["v"]).toBe("");
    const visible = await app.query("select count(*)::int as n from idempotency_key");
    expect(visible.rows[0]?.["n"]).toBe(0);
  });

  it("the transitional policy keeps the runtime role working on every other table", async () => {
    expect(
      await refusal(
        app,
        ALICE,
        `insert into audit_entry (audit_id, actor_type, action, entity_type, entity_id, correlation_id)
         values (gen_random_uuid(), 'system', 'rls.batch1', 'probe', 'b1', 'rls-batch1')`,
      ),
    ).toBeNull();
    const migrations = await app.query("select count(*)::int as n from schema_migrations");
    expect(migrations.rows[0]?.["n"]).toBeGreaterThan(0);
  });

  it("refuses an empty principal before a connection is taken", () => {
    expect(() => new PrincipalQueryable(appPool, "")).toThrow(/needs a principal/);
  });
});
