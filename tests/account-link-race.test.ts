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
 * docs/governance/ACCOUNT-LINK-CONCURRENCY.md §3):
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
import { memoryPersistence, postgresPersistence, type Persistence } from "../src/platform/persistence/backends.js";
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
  private fail: { req: string; op: string; error: Error } | undefined;
  /** Calls that have entered the real repository and not yet returned, as `req:op`. */
  readonly inFlight = new Map<string, number>();

  /** Makes the first `op` call by `req` throw `error` instead of reaching the store. */
  failAt(req: string, op: string, error: Error): void {
    this.fail = { req, op, error };
  }

  /** True while `req` is inside a call to `op` that has not returned. */
  isInside(req: string, op: string): boolean {
    return (this.inFlight.get(`${req}:${op}`) ?? 0) > 0;
  }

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
          const fail = self.fail;
          if (fail && fail.op === name && request.getStore() === fail.req) {
            self.fail = undefined;
            self.log(`${name} FAILED (injected)`, true, fail.error.message);
            throw fail.error;
          }
          const key = `${request.getStore() ?? "-"}:${name}`;
          const inTx = args.some(
            (a) => typeof a === "object" && a !== null && "handle" in a && Boolean((a as { handle: unknown }).handle),
          );
          const shown = args
            .filter((a) => typeof a === "string")
            .map((a) => String(a).slice(0, 24))
            .join(",");
          self.inFlight.set(key, (self.inFlight.get(key) ?? 0) + 1);
          try {
            const result = await original.apply(target, args);
            self.log(`${name}(${shown})`, inTx, `-> ${summarise(result)}`);
            return result;
          } catch (error) {
            self.log(`${name}(${shown})`, inTx, `!! ${(error as Error).message.slice(0, 90)}`);
            throw error;
          } finally {
            self.inFlight.set(key, (self.inFlight.get(key) ?? 1) - 1);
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

/**
 * What let B go: `"lock"` when A was observed blocked on B's keys, `"done"`
 * when A answered first. On the fixed code every scenario that shares a key
 * must report `"lock"`; `"done"` there would mean A decided while B held the
 * keys, which is exactly what the locks exist to make impossible.
 */
type Gate = (done: Promise<unknown>) => Promise<"lock" | "done">;

function settledFlag(done: Promise<unknown>): () => boolean {
  let settled = false;
  void done.then(
    () => (settled = true),
    () => (settled = true),
  );
  return () => settled;
}

/** PostgreSQL: a session of this database waiting on a lock, or `done` settles. */
const pgLockWait: Gate = async (done) => {
  const settled = settledFlag(done);
  for (;;) {
    if (settled()) return "done";
    const waiting = await pool!.query(
      `select count(*)::int as n from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`,
    );
    if (waiting.rows[0].n > 0) return "lock";
    await new Promise((resolve) => setImmediate(resolve));
  }
};

/**
 * Memory: A is inside `lockAccountLinkKeys` and still inside it after a full
 * macrotask turn. The memory lock registers A in the key's queue synchronously
 * and a free key resolves in microtasks, so once every microtask has drained
 * and A has not returned, A is queued behind a key B holds — the same state
 * `pg_stat_activity` reports for PostgreSQL.
 */
function memoryLockWait(stepper: Stepper): Gate {
  return async (done) => {
    const settled = settledFlag(done);
    for (;;) {
      await new Promise((resolve) => setImmediate(resolve));
      if (settled()) return "done";
      if (stepper.isInside("A", "lockAccountLinkKeys")) {
        await new Promise((resolve) => setImmediate(resolve));
        if (stepper.isInside("A", "lockAccountLinkKeys") && !settled()) return "lock";
      }
    }
  };
}

/** Advisory locks still held by any session of the test database. */
async function heldAdvisoryLocks(): Promise<number> {
  return count(
    `select count(*)::int as n from pg_locks l join pg_database d on d.oid = l.database
      where l.locktype = 'advisory' and d.datname = current_database()`,
  );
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

/** POST /v1/identities — the anonymous first contact a product makes for a new channel account. */
function firstContact(core: CoreApp) {
  return (tag: string, externalId: string) =>
    request.run(tag, () =>
      core.router.handle({
        method: "POST",
        url: "/v1/identities",
        body: { channel_type: "telegram", external_id: externalId, source_system: "wasla-market" },
        headers: {},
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
 * Returns both answers, whether B really parked, and what released it.
 */
async function stepped(
  stepper: Stepper,
  b: () => ReturnType<ReturnType<typeof linker>>,
  a: () => ReturnType<ReturnType<typeof linker>>,
  parkOp: string,
  gate: Gate = pgLockWait,
) {
  let releaseB!: () => void;
  const release = new Promise<void>((resolve) => (releaseB = resolve));
  const parked = stepper.parkAt("B", parkOp, release);
  const bAnswer = b();
  const first = await Promise.race([parked.then(() => "parked" as const), bAnswer.then(() => "answered" as const)]);
  const aAnswer = a();
  const released = await gate(aAnswer);
  releaseB();
  const [ra, rb] = await Promise.all([aAnswer, bAnswer]);
  return { a: ra, b: rb, parked: first === "parked", released };
}

/**
 * The stepped run did what it claims: B was parked inside its decision, and A
 * was seen blocked on B's keys before B was let go. Without this a renamed
 * repository method or a lock that never blocks would quietly turn every
 * scenario into two sequential calls, which pass for the wrong reason.
 */
function expectSerialisedByLock(run: { parked: boolean; released: "lock" | "done" }, trace: string): void {
  expect(run.parked, `B never parked\n${trace}`).toBe(true);
  expect(run.released, `A decided while B held the keys\n${trace}`).toBe("lock");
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
  let store: Persistence;
  let marketToken: string;

  beforeEach(async () => {
    ({ core, stepper, store } = await make());
    marketToken = await serviceToken(core, "wasla-market");
    market = linker(core, marketToken);
    move = linker(core, await serviceToken(core, "wasla-move"));
  });

  it("two identical links where the loser read the channel before the winner committed: [200, 201], one row, no review case", async () => {
    for (let i = 0; i < ITERATIONS; i += 1) {
      const acct = `mkt-race-${i}`;
      const tg = `tg-race-${i}`;
      stepper.trace = [];
      const run = await stepped(
        stepper,
        () => market("B", acct, tg),
        () => market("A", acct, tg),
        "findActiveAccountLink",
      );
      const { a, b } = run;
      expectSerialisedByLock(run, stepper.render());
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
      expect(await heldAdvisoryLocks()).toBe(0);
    }
  });

  it("a real conflict under the same interleaving is still a 409 naming the winner, with one review case", async () => {
    for (let i = 0; i < ITERATIONS; i += 1) {
      const acct = `mkt-conflict-${i}`;
      stepper.trace = [];
      const run = await stepped(
        stepper,
        () => market("B", acct, `tg-b-${i}`),
        () => market("A", acct, `tg-a-${i}`),
        "findActiveAccountLink",
      );
      const { a, b } = run;
      expectSerialisedByLock(run, stepper.render());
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
      expect(await heldAdvisoryLocks()).toBe(0);
    }
  });

  it("two accounts of one person in one product, raced: one 201, one 409 identity_linked_elsewhere", async () => {
    for (let i = 0; i < ITERATIONS; i += 1) {
      const tg = `tg-same-${i}`;
      stepper.trace = [];
      const run = await stepped(
        stepper,
        () => market("B", `mkt-b-${i}`, tg),
        () => market("A", `mkt-a-${i}`, tg),
        "findActiveAccountLink",
      );
      const { a, b } = run;
      expectSerialisedByLock(run, stepper.render());
      expect([a.status, b.status].sort(), stepper.render()).toEqual([201, 409]);
      expect(await count("select count(*)::int as n from identity_link where external_id = $1", [tg])).toBe(1);
      expect(
        await count(
          `select count(*)::int as n from account_link_review_case
            where conflict_kind = 'identity_linked_elsewhere' and account_id in ($1, $2)`,
          [`mkt-a-${i}`, `mkt-b-${i}`],
        ),
      ).toBe(1);
      expect(await heldAdvisoryLocks()).toBe(0);
    }
  });

  it("two products linking the same verified channel at once: both 201, one identity, nothing merged", async () => {
    for (let i = 0; i < ITERATIONS; i += 1) {
      const tg = `tg-both-${i}`;
      stepper.trace = [];
      const run = await stepped(
        stepper,
        () => move("B", `drv-${i}`, tg),
        () => market("A", `mkt-${i}`, tg),
        "findActiveAccountLink",
      );
      const { a, b } = run;
      expectSerialisedByLock(run, stepper.render());
      expect([a.status, b.status], stepper.render()).toEqual([201, 201]);
      expect(field(a, "identity_id")).toBe(field(b, "identity_id"));
      expect(await count("select count(*)::int as n from identity_link where external_id = $1", [tg])).toBe(1);
      expect(await count("select count(*)::int as n from account_link_review_case")).toBe(0);
      expect(await heldAdvisoryLocks()).toBe(0);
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
      expect(await heldAdvisoryLocks()).toBe(0);
    }
  });

  // Market S18 against Core main 9c6ae5f (run 49735968672): eight simultaneous
  // first contacts for one new channel account answered 500 to the losers of
  // UNIQUE (channel_type, external_id); measured locally 91 of 320 answers.
  it("an 8-way first-contact herd on POST /v1/identities: one 201, seven 200, one identity, one event, one audit", async () => {
    const contact = firstContact(core);
    for (let i = 0; i < ITERATIONS; i += 1) {
      const ext = `tg-first-${i}`;
      const answers = await Promise.all(Array.from({ length: 8 }, (_, n) => contact(`R${n}`, ext)));
      expect(answers.map((r) => r.status).sort(), JSON.stringify(answers.map((r) => r.body))).toEqual([200, 200, 200, 200, 200, 200, 200, 201]);
      expect(new Set(answers.map((r) => field(r, "identity_id"))).size).toBe(1);
      expect(new Set(answers.map((r) => field(r, "principal_id"))).size).toBe(1);
      const id = field(answers[0]!, "identity_id");
      expect(await count("select count(*)::int as n from identity_link where external_id = $1", [ext])).toBe(1);
      expect(await count("select count(*)::int as n from principal where identity_id = $1", [id])).toBe(1);
      expect(await count("select count(*)::int as n from outbox where event_type = 'core.identity.verified' and entity_id = $1", [id])).toBe(1);
      expect(await count("select count(*)::int as n from audit_entry where action = 'identity.registered' and entity_id = $1", [id])).toBe(1);
      expect(await heldAdvisoryLocks()).toBe(0);
    }
    // A loser stages nothing: no identity exists without its link.
    expect(await count("select count(*)::int as n from identity i where not exists (select 1 from identity_link l where l.identity_id = i.identity_id)")).toBe(0);
  });

  it("two channels of one person linking two accounts of one product: disjoint keys, the unique index settles it, a real 409", async () => {
    // No key is shared, so the locks do not serialise these two; the partial
    // unique index `account_link_identity_active_key` does, and the loser's
    // bounded RACE_KEYS retry re-reads under its own locks. B is parked at its
    // write, after it has decided "this person has no market account yet".
    const first = await move("seed", "drv-two", "tg-two");
    expect(first.status).toBe(201);
    const identityId = field(first, "identity_id")!;
    await store.boundary.run(async (scope) => {
      await store.identity.insertLink(
        {
          identity_link_id: crypto.randomUUID(),
          identity_id: identityId,
          channel_type: "phone",
          external_id: "+966500000002",
          verified_at: VERIFIED,
          created_at: START.toISOString(),
          erasure_requested_at: null,
        },
        scope,
      );
    });
    stepper.trace = [];
    const phone = (tag: string, acct: string) =>
      request.run(tag, () =>
        core.router.handle({
          method: "POST",
          url: "/v1/account-links",
          body: { account_id: acct, channel_type: "phone", external_id: "+966500000002", verified_at: VERIFIED },
          headers: { authorization: `Bearer ${marketToken}` },
        }),
      );
    const run = await stepped(stepper, () => phone("B", "mkt-two-b"), () => market("A", "mkt-two-a", "tg-two"), "insertAccountLink");
    expect(run.parked, stepper.render()).toBe(true);
    expect(run.released, stepper.render()).toBe("done");
    expect(run.a.status, stepper.render()).toBe(201);
    expect(run.b.status, stepper.render()).toBe(409);
    expect(JSON.stringify(run.b.body)).toContain(field(run.a, "account_link_id")!);
    expect(stepper.render()).toMatch(/insertAccountLink\(\) !! .*account_link_identity_active_key/);
    expect(
      await count("select count(*)::int as n from account_link where identity_id = $1 and system = 'wasla-market'", [identityId]),
    ).toBe(1);
    expect(
      await count("select count(*)::int as n from account_link_review_case where conflict_kind = 'identity_linked_elsewhere'"),
    ).toBe(1);
    expect(await heldAdvisoryLocks()).toBe(0);
  });

  it("an error thrown inside the decision rolls back, writes nothing and releases the locks at once", async () => {
    stepper.failAt("B", "insertAccountLink", new Error("injected store failure"));
    const auditsBefore = await count("select count(*)::int as n from audit_entry");
    const outboxBefore = await count("select count(*)::int as n from outbox");
    const b = await market("B", "mkt-fail", "tg-fail");
    expect(b.status).toBe(500);
    expect(stepper.render()).toMatch(/B \[tx\] ROLLBACK/);
    expect(await heldAdvisoryLocks()).toBe(0);
    expect(await count("select count(*)::int as n from account_link where account_id = 'mkt-fail'")).toBe(0);
    expect(await count("select count(*)::int as n from identity_link where external_id = 'tg-fail'")).toBe(0);
    expect(await count("select count(*)::int as n from audit_entry")).toBe(auditsBefore);
    expect(await count("select count(*)::int as n from outbox")).toBe(outboxBefore);
    const again = await market("A", "mkt-fail", "tg-fail");
    expect(again.status).toBe(201);
    expect(await heldAdvisoryLocks()).toBe(0);
  });

  it("a waiter cancelled by the database rolls back and the holder still decides alone", async () => {
    let releaseB!: () => void;
    const release = new Promise<void>((resolve) => (releaseB = resolve));
    const parked = stepper.parkAt("B", "findActiveAccountLink", release);
    const bAnswer = market("B", "mkt-cancel", "tg-cancel");
    await parked;
    const aAnswer = market("A", "mkt-cancel", "tg-cancel");
    expect(await pgLockWait(aAnswer)).toBe("lock");
    const cancelled = await pool!.query(
      `select pg_cancel_backend(pid) as ok from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`,
    );
    expect(cancelled.rows).toEqual([{ ok: true }]);
    const a = await aAnswer;
    expect(a.status).toBe(500);
    releaseB();
    const b = await bAnswer;
    expect(b.status, stepper.render()).toBe(201);
    expect(await count("select count(*)::int as n from account_link where account_id = 'mkt-cancel'")).toBe(1);
    expect(await count("select count(*)::int as n from account_link_review_case")).toBe(0);
    expect(await heldAdvisoryLocks()).toBe(0);
  });

  it("a holder whose connection dies frees its locks: the waiter decides, nothing of the holder is kept", async () => {
    let releaseB!: () => void;
    const release = new Promise<void>((resolve) => (releaseB = resolve));
    const parked = stepper.parkAt("B", "findActiveAccountLink", release);
    const bAnswer = market("B", "mkt-dead", "tg-dead");
    await parked;
    const killed = await pool!.query(
      `select pg_terminate_backend(pid) as ok from pg_stat_activity
        where datname = current_database() and state = 'idle in transaction'`,
    );
    expect(killed.rows).toEqual([{ ok: true }]);
    const a = await market("A", "mkt-dead", "tg-dead");
    expect(a.status, stepper.render()).toBe(201);
    releaseB();
    const b = await bAnswer;
    expect(b.status, stepper.render()).toBeGreaterThanOrEqual(500);
    expect(await count("select count(*)::int as n from account_link where account_id = 'mkt-dead'")).toBe(1);
    expect(await heldAdvisoryLocks()).toBe(0);
    // The pool is still usable: the dead client was discarded, not handed out again.
    const after = await market("C", "mkt-dead", "tg-dead");
    expect(after.status).toBe(200);
  });

  it("a retry after the race settled is an idempotent 200 that writes nothing", async () => {
    const run = await stepped(stepper, () => market("B", "mkt-retry", "tg-retry"), () => market("A", "mkt-retry", "tg-retry"), "findActiveAccountLink");
    expectSerialisedByLock(run, stepper.render());
    expect([run.a.status, run.b.status].sort()).toEqual([200, 201]);
    const audits = await count("select count(*)::int as n from audit_entry");
    const outbox = await count("select count(*)::int as n from outbox");
    const again = await market("C", "mkt-retry", "tg-retry");
    expect(again.status).toBe(200);
    expect(await count("select count(*)::int as n from audit_entry")).toBe(audits);
    expect(await count("select count(*)::int as n from outbox")).toBe(outbox);
  });
});

/**
 * The same stepped interleavings on the in-memory reference store.
 *
 * The memory lock is a per-key promise queue released when the journal
 * settles; it has to give the products the same answers as the advisory lock,
 * or the reference backend certifies behaviour production does not have. The
 * gate here is the memory equivalent of the lock wait: A is queued inside
 * `lockAccountLinkKeys` behind a key B holds.
 */
describe("account-link races, stepped (memory)", () => {
  let core: CoreApp;
  let stepper: Stepper;
  let store: Persistence;
  let market: ReturnType<typeof linker>;
  let move: ReturnType<typeof linker>;

  beforeEach(async () => {
    const clock = new FixedClock(START);
    const base = memoryPersistence(clock);
    stepper = new Stepper();
    store = { ...base, identity: stepper.identity(base.identity), boundary: stepper.boundary(base.boundary) };
    core = createCoreApp({ clock, persistence: store, rateLimit: false });
    market = linker(core, await serviceToken(core, "wasla-market"));
    move = linker(core, await serviceToken(core, "wasla-move"));
  });

  const reviewCases = async () => (await store.identity.listReviewCases(undefined, 1000)).length;
  const linked = async (system: "wasla-market" | "wasla-move", acct: string) =>
    store.identity.findActiveAccountLink(system, acct);

  it("two identical links: [200, 201], one link, no review case, one audit", async () => {
    for (let i = 0; i < ITERATIONS; i += 1) {
      stepper.trace = [];
      const run = await stepped(
        stepper,
        () => market("B", `m-race-${i}`, `tg-race-${i}`),
        () => market("A", `m-race-${i}`, `tg-race-${i}`),
        "findActiveAccountLink",
        memoryLockWait(stepper),
      );
      expectSerialisedByLock(run, stepper.render());
      expect([run.a.status, run.b.status].sort(), stepper.render()).toEqual([200, 201]);
      expect(field(run.a, "account_link_id")).toBe(field(run.b, "account_link_id"));
      expect((await linked("wasla-market", `m-race-${i}`))?.account_link_id).toBe(field(run.a, "account_link_id"));
      expect(await reviewCases()).toBe(0);
      const audits = (await store.audit.entries()).filter(
        (e) => e.action === "account.linked" && e.entity_id === field(run.a, "account_link_id"),
      );
      expect(audits).toHaveLength(1);
    }
  });

  it("a real conflict on one account: [201, 409] naming the winner, one review case, loser's channel never created", async () => {
    for (let i = 0; i < ITERATIONS; i += 1) {
      stepper.trace = [];
      const run = await stepped(
        stepper,
        () => market("B", `m-conflict-${i}`, `tg-b-${i}`),
        () => market("A", `m-conflict-${i}`, `tg-a-${i}`),
        "findActiveAccountLink",
        memoryLockWait(stepper),
      );
      expectSerialisedByLock(run, stepper.render());
      const winner = [run.a, run.b].find((r) => r.status === 201)!;
      const loser = [run.a, run.b].find((r) => r.status === 409)!;
      expect([run.a.status, run.b.status].sort(), stepper.render()).toEqual([201, 409]);
      expect(JSON.stringify(loser.body)).toContain(field(winner, "account_link_id")!);
      expect(await reviewCases()).toBe(i + 1);
      const loserChannel = loser === run.a ? `tg-a-${i}` : `tg-b-${i}`;
      expect(await store.identity.findLink("telegram", loserChannel)).toBeUndefined();
    }
  });

  it("two accounts on one channel: one 201, one 409 identity_linked_elsewhere", async () => {
    for (let i = 0; i < ITERATIONS; i += 1) {
      stepper.trace = [];
      const run = await stepped(
        stepper,
        () => market("B", `m-b-${i}`, `tg-same-${i}`),
        () => market("A", `m-a-${i}`, `tg-same-${i}`),
        "findActiveAccountLink",
        memoryLockWait(stepper),
      );
      expectSerialisedByLock(run, stepper.render());
      expect([run.a.status, run.b.status].sort(), stepper.render()).toEqual([201, 409]);
      const cases = await store.identity.listReviewCases(undefined, 1000);
      expect(cases.filter((c) => c.conflict_kind === "identity_linked_elsewhere")).toHaveLength(i + 1);
    }
  });

  it("two products on one channel: both 201 on one identity, no review case", async () => {
    for (let i = 0; i < ITERATIONS; i += 1) {
      stepper.trace = [];
      const run = await stepped(
        stepper,
        () => move("B", `d-${i}`, `tg-both-${i}`),
        () => market("A", `m-${i}`, `tg-both-${i}`),
        "findActiveAccountLink",
        memoryLockWait(stepper),
      );
      expectSerialisedByLock(run, stepper.render());
      expect([run.a.status, run.b.status], stepper.render()).toEqual([201, 201]);
      expect(field(run.a, "identity_id")).toBe(field(run.b, "identity_id"));
      expect(await reviewCases()).toBe(0);
    }
  });

  it("an 8-way identical herd: one 201, seven 200", async () => {
    for (let i = 0; i < ITERATIONS; i += 1) {
      const answers = await Promise.all(Array.from({ length: 8 }, (_, n) => market(`R${n}`, `m-herd-${i}`, `tg-herd-${i}`)));
      expect(answers.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 200, 200, 200, 201]);
      expect(new Set(answers.map((r) => field(r, "account_link_id"))).size).toBe(1);
    }
    expect(await reviewCases()).toBe(0);
  });

  it("an 8-way first-contact herd on POST /v1/identities: one 201, seven 200 naming one identity", async () => {
    const contact = firstContact(core);
    for (let i = 0; i < ITERATIONS; i += 1) {
      const answers = await Promise.all(Array.from({ length: 8 }, (_, n) => contact(`R${n}`, `tg-first-${i}`)));
      expect(answers.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 200, 200, 200, 201]);
      expect(new Set(answers.map((r) => field(r, "identity_id"))).size).toBe(1);
    }
  });

  it("a failure inside the decision rolls back and releases the keys: the next call is not blocked", async () => {
    stepper.failAt("B", "insertAccountLink", new Error("injected store failure"));
    const b = await market("B", "m-fail", "tg-fail");
    expect(b.status).toBe(500);
    expect(await linked("wasla-market", "m-fail")).toBeUndefined();
    expect(await store.identity.findLink("telegram", "tg-fail")).toBeUndefined();
    const again = await market("A", "m-fail", "tg-fail");
    expect(again.status).toBe(201);
  });

  it("refuses a lock outside a transaction and takes a repeated key once instead of waiting on itself", async () => {
    await expect(store.identity.lockAccountLinkKeys({ handle: null }, ["account:x"])).rejects.toThrow(/inside a transaction/);
    const taken = await store.boundary.run(async (scope) => {
      await store.identity.lockAccountLinkKeys(scope, ["account:x", "account:x", "channel:y"]);
      return "taken";
    });
    expect(taken).toBe("taken");
  });
});
