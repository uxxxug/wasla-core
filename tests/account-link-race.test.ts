/**
 * Account-link races on real PostgreSQL, stepped explicitly (ADR 0027, ADR 0031).
 *
 * Why this file exists. `settles two racing links of one account to one row` in
 * `account-links.test.ts` fires two identical links with `Promise.all` and was
 * observed to answer `[201, 409]` instead of `[200, 201]` — about 1 run in 20
 * on a local PostgreSQL. A luck-based test can show a race exists; it cannot
 * say which interleaving produced it, and it cannot prove a fix. This file
 * removes the luck: request B is parked at a chosen repository call and request
 * A is only let go once B is parked, so the interleaving is the test's choice.
 *
 * The interleaving that produced the false 409 (see the recorded trace in
 * docs/evidence/account-link-race.md):
 *
 *   B  findLink(telegram, tg)          -> none            (autocommit snapshot 1)
 *   A  ...whole link, BEGIN..COMMIT    -> 201
 *   B  findActiveAccountLink(acct)     -> A's link        (autocommit snapshot 2)
 *   B  identity undefined !== A's identity  -> "account linked elsewhere" 409,
 *      and a review case opened for a conflict that does not exist.
 *
 * The two reads the decision rests on were separate statements on the pool,
 * each with its own READ COMMITTED snapshot, so B decided on a world that never
 * existed: "nobody owns this channel, and this account belongs to the person
 * who owns this channel". No unique key fires — B never reaches a write — so
 * the RACE_KEYS retry could not catch it.
 *
 * The gate that releases B is a state, not a timer: it opens when A has
 * answered, or when PostgreSQL reports a session of this database waiting on a
 * lock (which is where A has to be once B holds the link's locks). Whichever
 * happens, the order of the reads is the one written here.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { writeFileSync } from "node:fs";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createCoreApp, type CoreApp } from "../src/app.js";
import { FixedClock } from "../src/platform/clock.js";
import { postgresPersistence, type Persistence } from "../src/platform/persistence/backends.js";
import type { TransactionBoundary } from "../src/platform/persistence/transaction.js";
import type { IdentityRepository } from "../src/modules/identity-access/ports.js";

const url = process.env.DATABASE_URL;
const START = new Date("2026-12-12T09:00:00.000Z");
const VERIFIED = "2026-12-12T08:59:00.000Z";
const TABLES = `account_link_review_case, account_link, membership, session, principal, identity_link,
  identity, organization, outbox, inbox, inbound_event, audit_entry, idempotency_key`;
/** Iterations of each stepped scenario inside one CI run. */
const ITERATIONS = Number(process.env.WASLA_RACE_ITERATIONS ?? 25);

type Pool = import("pg").Pool;
let pool: Pool | undefined;

/** Which request a repository call belongs to. */
const request = new AsyncLocalStorage<string>();

interface TraceLine {
  seq: number;
  req: string;
  op: string;
  in_tx: boolean;
  detail: string;
}

/**
 * Wraps the identity repository and the transaction boundary so every read,
 * write and transaction boundary is logged with the request that made it, and
 * so one chosen call can be parked until the test releases it.
 */
class Stepper {
  trace: TraceLine[] = [];
  private seq = 0;
  private park: { req: string; op: string; reached: () => void; release: Promise<void> } | undefined;

  log(op: string, inTx: boolean, detail: string): void {
    this.trace.push({ seq: ++this.seq, req: request.getStore() ?? "-", op, in_tx: inTx, detail });
  }

  /** Parks the first `op` call made by `req` until `release` settles. */
  parkAt(req: string, op: string, release: Promise<void>): Promise<void> {
    return new Promise((reached) => {
      this.park = { req, op, reached, release };
    });
  }

  private async maybePark(op: string): Promise<void> {
    const park = this.park;
    if (park && park.op === op && request.getStore() === park.req) {
      this.park = undefined;
      this.log(`PARKED before ${op}`, false, "");
      park.reached();
      await park.release;
      this.log(`RELEASED ${op}`, false, "");
    }
  }

  identity(repo: IdentityRepository): IdentityRepository {
    const self = this;
    const summarise = (value: unknown): string => {
      if (value === undefined) return "none";
      if (typeof value !== "object" || value === null) return String(value);
      const row = value as Record<string, unknown>;
      return String(row["account_link_id"] ?? row["identity_link_id"] ?? row["identity_id"] ?? "row").slice(0, 8);
    };
    return new Proxy(repo, {
      get(target, prop, receiver) {
        const original = Reflect.get(target, prop, receiver);
        if (typeof original !== "function") return original;
        const name = String(prop);
        return async (...args: unknown[]) => {
          await self.maybePark(name);
          const inTx = args.some(
            (a) => typeof a === "object" && a !== null && "handle" in a && Boolean((a as { handle: unknown }).handle),
          );
          const shown = args
            .filter((a) => typeof a === "string")
            .map((a) => String(a).slice(0, 24))
            .join(",");
          try {
            const result = await original.apply(target, args);
            self.log(`${name}(${shown})`, inTx, `-> ${summarise(result)}`);
            return result;
          } catch (error) {
            self.log(`${name}(${shown})`, inTx, `!! ${(error as Error).message.slice(0, 90)}`);
            throw error;
          }
        };
      },
    });
  }

  boundary(inner: TransactionBoundary): TransactionBoundary {
    return {
      run: async (work) => {
        this.log("BEGIN", true, "");
        try {
          const out = await inner.run(work);
          this.log("COMMIT", true, "");
          return out;
        } catch (error) {
          this.log("ROLLBACK", true, (error as Error).message.slice(0, 90));
          throw error;
        }
      },
    };
  }

  render(): string {
    return this.trace
      .map((t) => `${String(t.seq).padStart(3)} ${t.req} ${t.in_tx ? "[tx]" : "[  ]"} ${t.op} ${t.detail}`)
      .join("\n");
  }
}

/** Resolves when a session of this database is waiting on a lock, or `done` settles. */
async function lockWaitOrDone(done: Promise<unknown>): Promise<void> {
  let settled = false;
  void done.then(
    () => (settled = true),
    () => (settled = true),
  );
  for (;;) {
    if (settled) return;
    const waiting = await pool!.query(
      `select count(*)::int as n from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`,
    );
    if (waiting.rows[0].n > 0) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function make(): Promise<{ core: CoreApp; stepper: Stepper; store: Persistence }> {
  if (!pool) {
    const { Pool } = await import("pg");
    pool = new Pool({ connectionString: url, max: 10 });
  }
  await pool.query(`truncate ${TABLES} restart identity cascade`);
  const clock = new FixedClock(START);
  const base = postgresPersistence(pool as never, clock);
  const stepper = new Stepper();
  const store: Persistence = { ...base, identity: stepper.identity(base.identity), boundary: stepper.boundary(base.boundary) };
  const core = createCoreApp({ clock, persistence: store, rateLimit: false });
  return { core, stepper, store };
}

async function serviceToken(core: CoreApp, serviceName: string): Promise<string> {
  const org = await core.organization.create({ name: serviceName, country_code: "SA", correlation_id: "c" });
  const registered = await core.identity.registerIdentity({
    channel_type: "partner_api",
    external_id: `${serviceName}-credential`,
    display_name: serviceName,
    service_name: serviceName,
    correlation_id: "c",
  });
  await core.identity.grantMembership({
    principal_id: registered.principal.principal_id,
    organization_id: org.organization_id,
    roles: ["service"],
    correlation_id: "c",
  });
  const { token } = await core.identity.issueSession({
    principal_id: registered.principal.principal_id,
    channel_type: "partner_api",
    correlation_id: "c",
  });
  return token;
}

function linker(core: CoreApp, token: string) {
  return (tag: string, accountId: string, externalId: string) =>
    request.run(tag, () =>
      core.router.handle({
        method: "POST",
        url: "/v1/account-links",
        body: { account_id: accountId, channel_type: "telegram", external_id: externalId, verified_at: VERIFIED },
        headers: { authorization: `Bearer ${token}` },
      }),
    );
}

const field = (response: { body?: unknown }, name: string) =>
  JSON.stringify(response.body).match(new RegExp(`"${name}":"([^"]+)"`))?.[1];

async function count(sql: string, params: unknown[] = []): Promise<number> {
  return (await pool!.query(sql, params)).rows[0].n as number;
}

/**
 * Runs B up to `parkOp`, then A to completion (or to its lock wait), then B.
 * Returns both answers and the trace.
 */
async function stepped(
  stepper: Stepper,
  b: () => ReturnType<ReturnType<typeof linker>>,
  a: () => ReturnType<ReturnType<typeof linker>>,
  parkOp: string,
) {
  let releaseB!: () => void;
  const release = new Promise<void>((resolve) => (releaseB = resolve));
  const parked = stepper.parkAt("B", parkOp, release);
  const bAnswer = b();
  await Promise.race([parked, bAnswer]);
  const aAnswer = a();
  await lockWaitOrDone(aAnswer);
  releaseB();
  const [ra, rb] = await Promise.all([aAnswer, bAnswer]);
  return { a: ra, b: rb };
}

afterAll(async () => {
  await pool?.end();
  pool = undefined;
});

describe.skipIf(!url)("account-link races, stepped (postgres)", () => {
  let core: CoreApp;
  let stepper: Stepper;
  let market: ReturnType<typeof linker>;
  let move: ReturnType<typeof linker>;

  beforeEach(async () => {
    ({ core, stepper } = await make());
    market = linker(core, await serviceToken(core, "wasla-market"));
    move = linker(core, await serviceToken(core, "wasla-move"));
  });

  it("two identical links where the loser read the channel before the winner committed: [200, 201], one row, no review case", async () => {
    for (let i = 0; i < ITERATIONS; i += 1) {
      const acct = `mkt-race-${i}`;
      const tg = `tg-race-${i}`;
      stepper.trace = [];
      const { a, b } = await stepped(
        stepper,
        () => market("B", acct, tg),
        () => market("A", acct, tg),
        "findActiveAccountLink",
      );
      if (process.env.WASLA_RACE_TRACE && i === 0) writeFileSync(process.env.WASLA_RACE_TRACE, stepper.render() + "\n");
      const statuses = [a.status, b.status].sort();
      if (statuses[0] !== 200 || statuses[1] !== 201) {
        throw new Error(`iteration ${i}: answered [${a.status} A, ${b.status} B]\n${stepper.render()}\n${JSON.stringify(b.body)}`);
      }
      expect(field(a, "account_link_id")).toBe(field(b, "account_link_id"));
      expect(field(a, "identity_id")).toBe(field(b, "identity_id"));
      expect(await count("select count(*)::int as n from account_link where account_id = $1", [acct])).toBe(1);
      expect(await count("select count(*)::int as n from identity_link where external_id = $1", [tg])).toBe(1);
      expect(
        await count("select count(*)::int as n from account_link_review_case where account_id = $1", [acct]),
      ).toBe(0);
      expect(
        await count(
          "select count(*)::int as n from audit_entry where action = 'account.linked' and entity_id = $1",
          [field(a, "account_link_id")],
        ),
      ).toBe(1);
    }
  });

  it("a real conflict under the same interleaving is still a 409 naming the winner, with one review case", async () => {
    for (let i = 0; i < ITERATIONS; i += 1) {
      const acct = `mkt-conflict-${i}`;
      const { a, b } = await stepped(
        stepper,
        () => market("B", acct, `tg-b-${i}`),
        () => market("A", acct, `tg-a-${i}`),
        "findActiveAccountLink",
      );
      const answers = [a, b];
      const winner = answers.find((r) => r.status === 201);
      const loser = answers.find((r) => r.status === 409);
      expect(answers.map((r) => r.status).sort(), stepper.render()).toEqual([201, 409]);
      expect(JSON.stringify(loser!.body)).toContain(field(winner!, "account_link_id")!);
      expect(field(loser!, "review_case_id")).toBeTruthy();
      expect(await count("select count(*)::int as n from account_link where account_id = $1", [acct])).toBe(1);
      expect(
        await count("select count(*)::int as n from account_link_review_case where account_id = $1", [acct]),
      ).toBe(1);
      // The loser's channel identity was never created: a refused link writes nothing.
      const loserChannel = loser === a ? `tg-a-${i}` : `tg-b-${i}`;
      expect(await count("select count(*)::int as n from identity_link where external_id = $1", [loserChannel])).toBe(0);
    }
  });

  it("two accounts of one person in one product, raced: one 201, one 409 identity_linked_elsewhere", async () => {
    for (let i = 0; i < ITERATIONS; i += 1) {
      const tg = `tg-same-${i}`;
      const { a, b } = await stepped(
        stepper,
        () => market("B", `mkt-b-${i}`, tg),
        () => market("A", `mkt-a-${i}`, tg),
        "findActiveAccountLink",
      );
      expect([a.status, b.status].sort(), stepper.render()).toEqual([201, 409]);
      expect(await count("select count(*)::int as n from identity_link where external_id = $1", [tg])).toBe(1);
      expect(
        await count(
          `select count(*)::int as n from account_link_review_case
            where conflict_kind = 'identity_linked_elsewhere' and account_id in ($1, $2)`,
          [`mkt-a-${i}`, `mkt-b-${i}`],
        ),
      ).toBe(1);
    }
  });

  it("two products linking the same verified channel at once: both 201, one identity, nothing merged", async () => {
    for (let i = 0; i < ITERATIONS; i += 1) {
      const tg = `tg-both-${i}`;
      const { a, b } = await stepped(
        stepper,
        () => move("B", `drv-${i}`, tg),
        () => market("A", `mkt-${i}`, tg),
        "findActiveAccountLink",
      );
      expect([a.status, b.status], stepper.render()).toEqual([201, 201]);
      expect(field(a, "identity_id")).toBe(field(b, "identity_id"));
      expect(await count("select count(*)::int as n from identity_link where external_id = $1", [tg])).toBe(1);
      expect(await count("select count(*)::int as n from account_link_review_case")).toBe(0);
    }
  });

  it("many identical links at once: exactly one 201, every other answer a 200 naming the same link", async () => {
    for (let i = 0; i < ITERATIONS; i += 1) {
      const acct = `mkt-herd-${i}`;
      const answers = await Promise.all(
        Array.from({ length: 8 }, (_, n) => market(`R${n}`, acct, `tg-herd-${i}`)),
      );
      const statuses = answers.map((r) => r.status).sort();
      expect(statuses, JSON.stringify(answers.map((r) => r.body))).toEqual([200, 200, 200, 200, 200, 200, 200, 201]);
      expect(new Set(answers.map((r) => field(r, "account_link_id"))).size).toBe(1);
      expect(await count("select count(*)::int as n from account_link where account_id = $1", [acct])).toBe(1);
      expect(await count("select count(*)::int as n from account_link_review_case")).toBe(0);
    }
  });

  it("a retry after the race settled is an idempotent 200 that writes nothing", async () => {
    await stepped(stepper, () => market("B", "mkt-retry", "tg-retry"), () => market("A", "mkt-retry", "tg-retry"), "findActiveAccountLink");
    const audits = await count("select count(*)::int as n from audit_entry");
    const outbox = await count("select count(*)::int as n from outbox");
    const again = await market("C", "mkt-retry", "tg-retry");
    expect(again.status).toBe(200);
    expect(await count("select count(*)::int as n from audit_entry")).toBe(audits);
    expect(await count("select count(*)::int as n from outbox")).toBe(outbox);
  });
});
