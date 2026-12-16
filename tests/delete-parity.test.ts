/**
 * What happens when a referenced row is deleted — and the proof that, in CORE,
 * almost nothing can be (milestone 17).
 *
 * The four parity cycles each ended with the same admission. Uniqueness,
 * checks, foreign keys and triggers are all rules about rows that exist, and
 * all four wrote down that the reference backend models no referential action
 * and that the delete halves of the append-only triggers are *unreachable*
 * rather than enforced. Unreachable was true when each cycle measured it and
 * nothing in the repository kept it true: a migration could add
 * `ON DELETE SET NULL`, or a store could grow a `deleteUsage`, and every
 * exemption that read "no caller can express this write" would become false
 * while the whole suite stayed green.
 *
 * This file is the thing that keeps it true, in four gates:
 *
 *   1. **The action of every key, against the catalog.** `REFERENTIAL_ACTIONS`
 *      declares the `ON DELETE` and `ON UPDATE` action of all 30 keys, and the
 *      gate reads `confdeltype`/`confupdtype` at run time. A migration that
 *      adds a cascade or a `SET NULL` the reference backend does not model
 *      fails here.
 *   2. **An unmodelled action must be unreachable.** Exactly one key is
 *      `ON DELETE CASCADE` and the reference backend models no cascade. That is
 *      only acceptable while no caller can delete the parent, so the gate
 *      asserts the absence of a plan delete rather than repeating the sentence.
 *   3. **Row removal happens only where it is declared.** A source scan for the
 *      two constructs that remove a row — `delete from` in SQL and `.delete(`
 *      on a map — fails on any file `DELETE_PATHS` does not name.
 *   4. **No port operation deletes a row undeclared.** The bundle's ports are
 *      walked at run time for removal-shaped method names, and the set must
 *      match a declaration that classifies each one as deleting a row or as
 *      releasing a lease. A new `deleteUsage` fails before it has a caller.
 *
 * And one gate that needs the database: every table a delete path touches has
 * no foreign key in either direction and no trigger, so "safe to delete from"
 * is read out of `pg_constraint` and `pg_trigger` instead of asserted.
 *
 * What this file does not do is add a delete path. Audit entries, ledger
 * entries, usage records and reputation signals are append-only by design and
 * the schema has triggers saying so. The work is to make that design enforced,
 * not to weaken it so that a cascade becomes observable.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { FixedClock } from "../src/platform/clock.js";
import {
  memoryPersistence,
  postgresPersistence,
  type Persistence,
} from "../src/platform/persistence/backends.js";
import {
  ACTION_CODES,
  KEYS_WITHOUT_A_REFERENCE_RULE,
  DELETE_PATHS,
  REFERENTIAL_ACTIONS,
  deletableTables,
  unmodelledActions,
  type ReferentialAction,
} from "../src/platform/persistence/delete-actions.js";
import {
  FOREIGN_KEYS,
  foreignKeyConstraints,
  type ForeignKeyRule,
} from "../src/platform/persistence/reference-keys.js";
import { NO_SCOPE } from "../src/platform/persistence/transaction.js";
import { circle, circleMember, seedPrincipal } from "./support/rows.js";

const url = process.env.DATABASE_URL;

/**
 * A method whose name suggests it removes something, and what it really does.
 *
 * Declared so the gate can be an equality rather than a filter: a new
 * removal-shaped operation fails this file until somebody classifies it, and
 * classifying it as `deletes a row` drags in gate 5, which asks the catalog
 * whether that table can be deleted from safely.
 */
interface RemovalShapedOperation {
  readonly port: string;
  readonly method: string;
  /**
   * `redacts in place` (ADR 0035) is an UPDATE that replaces a raw value with
   * a marker and keeps the row: nothing is removed, so it needs no
   * `DELETE_PATHS` entry, and the source scan above still fails if its
   * implementation reaches for `.delete(` or `delete from`.
   */
  readonly kind: "deletes a row" | "releases a lease" | "redacts in place";
  readonly note: string;
  /**
   * The table the operation removes from, when it is not the port's own name.
   *
   * Declared per operation rather than per port since the trust store landed:
   * one port removes from four tables, and a map keyed by port cannot say
   * which. `PORT_TABLES` still holds for the two stores whose port name is not
   * their table name and whose every removal touches that one table.
   */
  readonly table?: string;
}

const REMOVAL_SHAPED: readonly RemovalShapedOperation[] = [
  {
    port: "inbox",
    method: "release",
    kind: "deletes a row",
    note: "releases a consumer's claim so a failed handler can be retried. The inbox is a claim ledger with no key in either direction and no trigger; keeping the row would make the retry impossible.",
  },
  {
    port: "rateLimit",
    method: "prune",
    kind: "deletes a row",
    note: "drops windows that have closed. Derived, bounded, reconstructible from the next request, referenced by nothing.",
  },
  {
    port: "retry",
    method: "release",
    kind: "deletes a row",
    note: "gives back an idempotency claim the handler did not earn — a refusal or a throw — so the caller can correct its request and resend it under the same key. Milestone 33 writes the row before the work to pick one of two concurrent twins; a claim with no answer behind it must not outlive the request that took it.",
  },
  {
    port: "outbox",
    method: "reclaimExpired",
    kind: "releases a lease",
    note: "clears an expired lease so another worker may claim the row. An UPDATE, not a DELETE: the envelope itself is the audit trail of what CORE published and is never removed.",
  },
  {
    port: "inbound",
    method: "reclaimExpired",
    kind: "releases a lease",
    note: "the same lease reclaim for inbound events, which replay reads afterwards — deleting one would make a historical replay unreproducible.",
  },
  {
    port: "delivery",
    method: "reclaimExpired",
    kind: "releases a lease",
    note: "the same lease reclaim for outbound webhook deliveries, whose attempt history is evidence for B-27 revival.",
  },
  {
    port: "notification",
    method: "reclaimExpired",
    kind: "releases a lease",
    note: "the same lease reclaim for notification dispatch.",
  },
  {
    port: "trust",
    method: "deleteRelationship",
    kind: "deletes a row",
    table: "trust_relationship",
    note: "lifts a decision about a person. A relationship row exists only while a decision stands; `none` is its absence. The row is a child of two identities and the parent of nothing.",
  },
  {
    port: "trust",
    method: "deleteMember",
    kind: "deletes a row",
    table: "trust_circle_member",
    note: "removes a seat: leaving, removal, a declined invitation, and the cascade a block writes across shared circles. A seat is an invitation or a membership, and the consent log — append-only — is what remembers the invitation.",
  },
  {
    port: "trust",
    method: "deleteCircle",
    kind: "deletes a row",
    table: "trust_circle",
    note: "deletes a circle its owner made, taking its seats first in the same transaction on both backends, so the cascade never fires on a row the reference store left behind.",
  },
  {
    port: "trust",
    method: "deleteEndorsement",
    kind: "deletes a row",
    table: "trust_endorsement",
    note: "withdraws an endorsement, or clears both consents when a block severs the pair. Hiding is a column, not a delete; a row with no standing consent on either side has nothing left to read.",
  },
  {
    port: "identity",
    method: "eraseIdentityLink",
    kind: "redacts in place",
    table: "identity_link",
    note: "replaces the raw channel identifier of a link no product still resolves through with `erased:<identity_link_id>` (ADR 0035). An UPDATE: the row, its id and its identity stay, so the link's history and every reference to the identity survive the erasure of the contact value.",
  },
];

/**
 * The ports whose name is not the name of the table they delete from.
 *
 * Two, and both for the same reason: the port is named after what it does for a
 * caller (`rateLimit`, `retry`) and the table after what it holds. Declared as a
 * map rather than inlined in the gate's filter, so a third one is a line here
 * instead of a second ternary nobody reads.
 */
const PORT_TABLES: Readonly<Record<string, string>> = {
  rateLimit: "rate_limit_counter",
  retry: "idempotency_key",
};

/** Every `.ts` file under a directory, recursively. */
function sourceFiles(root: string): readonly string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) walk(path);
      else if (path.endsWith(".ts")) out.push(path);
    }
  };
  walk(root);
  return out;
}

/** Method names a port exposes, own and inherited. */
function methodsOf(port: object): readonly string[] {
  const names = new Set<string>();
  let current: object | null = port;
  while (current && current !== Object.prototype) {
    for (const name of Object.getOwnPropertyNames(current)) {
      if (typeof (port as Record<string, unknown>)[name] === "function") names.add(name);
    }
    current = Object.getPrototypeOf(current);
  }
  return [...names];
}

/** Removal-shaped operations the bundle actually exposes. */
function removalShapedOperations(store: Persistence): readonly string[] {
  const found: string[] = [];
  for (const [portName, port] of Object.entries(store as unknown as Record<string, unknown>)) {
    if (!port || typeof port !== "object") continue;
    for (const method of methodsOf(port)) {
      // Two families of name. The first is what a delete is usually called;
      // the second is what one gets called when somebody does not want to call
      // it a delete. Both have to be classified.
      if (/^(delete|remove|purge|drop|destroy|erase|discard|evict)/i.test(method)) {
        found.push(`${portName}.${method}`);
      } else if (/^(release|prune|forget|clear|expire|reclaim|truncate)/i.test(method)) {
        found.push(`${portName}.${method}`);
      }
    }
  }
  return [...new Set(found)].sort();
}

describe("delete-path parity", () => {
  it("declares an action for every foreign key, and no others", () => {
    const declared = Object.keys(REFERENTIAL_ACTIONS).sort();
    // `FOREIGN_KEYS` restates 29 of the schema's 30; the thirtieth is exempt
    // from the reference rules and still has a referential action, so it is
    // named rather than quietly allowed through.
    const keys = [...foreignKeyConstraints(), ...KEYS_WITHOUT_A_REFERENCE_RULE].sort();
    expect(
      keys.filter((name) => !declared.includes(name)),
      "a foreign key has no declared referential action, so nothing says what the database does when its parent is deleted",
    ).toEqual([]);
    expect(
      declared.filter((name) => !keys.includes(name)),
      "an action is declared for a key FOREIGN_KEYS does not know",
    ).toEqual([]);
  });

  it("gives every unmodelled action a reason and no reachable delete", () => {
    const unmodelled = unmodelledActions();
    // Not asserted empty: one cascade is legitimately unmodelled. Asserted
    // *justified*, which is a different and checkable claim.
    const unexplained = unmodelled.filter(
      (name) => (REFERENTIAL_ACTIONS[name]?.why ?? "").trim().length === 0,
    );
    expect(unexplained, "an unmodelled referential action with no recorded reason").toEqual([]);

    const rules = Object.entries(FOREIGN_KEYS as Record<string, readonly ForeignKeyRule[]>).flatMap(
      ([child, keyRules]) => keyRules.map((rule) => ({ ...rule, child })),
    );
    const reachable: string[] = [];
    for (const name of unmodelled) {
      const rule = rules.find((candidate) => candidate.constraint === name);
      if (!rule) continue;
      // An unmodelled `ON DELETE` action only stays invisible while the parent
      // cannot be deleted. If a delete path ever touches the parent table, the
      // two backends diverge the moment it runs.
      if (deletableTables().includes(rule.parent)) {
        reachable.push(`${name}: ${rule.parent} is in DELETE_PATHS`);
      }
    }
    expect(
      reachable,
      "an unmodelled referential action is now reachable: a delete path touches the parent table, so Postgres would cascade or null out rows the reference backend would keep",
    ).toEqual([]);
  });

  it("offers no port operation that deletes the parent of an unmodelled action", () => {
    const store = memoryPersistence(new FixedClock());
    const rules = Object.entries(FOREIGN_KEYS as Record<string, readonly ForeignKeyRule[]>).flatMap(
      ([, keyRules]) => keyRules,
    );
    const parents = new Set(
      unmodelledActions()
        .map((name) => rules.find((rule) => rule.constraint === name)?.parent)
        .filter((parent): parent is string => parent !== undefined),
    );
    // `plan` and `identity` are the only entries today. A delete would be called deletePlan,
    // removePlan or retirePlan-that-really-deletes; the first two are caught by
    // name here and the third by the removal-shape gate below.
    const offenders: string[] = [];
    for (const [portName, port] of Object.entries(store as unknown as Record<string, unknown>)) {
      if (!port || typeof port !== "object") continue;
      for (const method of methodsOf(port)) {
        for (const parent of parents) {
          const singular = parent.replace(/_([a-z])/g, (_match, letter: string) =>
            letter.toUpperCase(),
          );
          if (new RegExp(`^(delete|remove|purge|drop)${singular}$`, "i").test(method)) {
            offenders.push(`${portName}.${method}`);
          }
        }
      }
    }
    expect(
      offenders,
      "a port now deletes the parent of a foreign key whose referential action the reference backend does not model; either model the action or drop the operation",
    ).toEqual([]);
    // `plan` and `identity`: the two parents no port operation deletes.
    expect(parents.size, "no unmodelled action to check: the gate would pass vacuously").toBe(2);
  });

  it("removes a row only in the places DELETE_PATHS names", () => {
    const declaredFiles = new Set(DELETE_PATHS.flatMap((path) => path.where));
    const offenders: string[] = [];
    for (const file of sourceFiles("src")) {
      const source = readFileSync(file, "utf8");
      // Three constructs remove a row in this codebase: a SQL `delete from` or
      // `truncate` in an adapter, `Map.delete` in a reference store, and
      // `Map.clear`, which is the same thing for every row at once. `clear`
      // appears nowhere in `src/` today and is scanned for anyway, because a
      // gate that only catches the delete somebody has already written is not
      // a gate.
      const removesRow =
        /delete\s+from\s+/i.test(source) ||
        /\btruncate\b/i.test(source) ||
        /\.delete\(/.test(source) ||
        /\.clear\(/.test(source);
      if (removesRow && !declaredFiles.has(file)) offenders.push(file);
    }
    expect(
      offenders,
      "a file removes a row and is not declared in DELETE_PATHS; every delete has to carry the reason it cannot break a referential rule or an append-only trigger",
    ).toEqual([]);
    // The declaration cannot rot in the other direction either: a path that no
    // longer deletes anything is a stale excuse for the tables it names.
    const stale = [...declaredFiles].filter((file) => {
      const source = readFileSync(file, "utf8");
      return !(
        /delete\s+from\s+/i.test(source) ||
        /\btruncate\b/i.test(source) ||
        /\.delete\(/.test(source) ||
        /\.clear\(/.test(source)
      );
    });
    expect(stale, "DELETE_PATHS names a file that no longer removes a row").toEqual([]);
  });

  it("classifies every removal-shaped port operation", () => {
    const store = memoryPersistence(new FixedClock());
    const live = removalShapedOperations(store);
    const declared = REMOVAL_SHAPED.map((entry) => `${entry.port}.${entry.method}`).sort();
    expect(
      live.filter((name) => !declared.includes(name)),
      "a port exposes a removal-shaped operation nothing classifies; if it deletes a row it needs an entry in DELETE_PATHS, and if it only releases a lease it needs to say so",
    ).toEqual([]);
    expect(
      declared.filter((name) => !live.includes(name)),
      "a classified operation no longer exists",
    ).toEqual([]);
    expect(
      REMOVAL_SHAPED.filter((entry) => entry.note.trim().length === 0),
      "a removal-shaped operation with no note",
    ).toEqual([]);
    // Every operation that really deletes must name a table DELETE_PATHS covers.
    const deletes = REMOVAL_SHAPED.filter((entry) => entry.kind === "deletes a row");
    const covered = new Set(deletableTables());
    expect(
      deletes.filter((entry) => !covered.has(entry.table ?? PORT_TABLES[entry.port] ?? entry.port)),
      "an operation deletes rows from a table DELETE_PATHS does not cover",
    ).toEqual([]);
  });
});

/**
 * The gates that need the live schema.
 *
 * "Safe to delete from" is not an opinion: it means the table is neither the
 * parent nor the child of a foreign key and carries no trigger. Read from the
 * catalog, because that is the only place that knows.
 */
describe.skipIf(!url)("delete-path parity against the live schema", () => {
  async function catalog() {
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString: url, max: 1 });
    try {
      const keys = await pool.query<{
        conname: string;
        child: string;
        parent: string;
        confdeltype: string;
        confupdtype: string;
      }>(
        `select con.conname, child.relname as child, parent.relname as parent,
                con.confdeltype, con.confupdtype
           from pg_constraint con
           join pg_class child on child.oid = con.conrelid
           join pg_class parent on parent.oid = con.confrelid
          where con.contype = 'f' and con.connamespace = 'public'::regnamespace`,
      );
      const triggers = await pool.query<{ tgname: string; relname: string }>(
        `select t.tgname, c.relname
           from pg_trigger t
           join pg_class c on c.oid = t.tgrelid
          where not t.tgisinternal and c.relnamespace = 'public'::regnamespace`,
      );
      return { keys: keys.rows, triggers: triggers.rows };
    } finally {
      await pool.end();
    }
  }

  it("declares each key's referential action exactly as the catalog does", async () => {
    const { keys } = await catalog();
    // 31 since 0022: identity_public_handle.identity_id references identity
    // (ADR 0021). 41 since 0023 added the trust graph's ten: the consent log's
    // `circle_id` is a plain uuid with no key, because a log that cascades with
    // the circle it records is not a log.
    // 42 since 0026: account_link.identity_id references identity (ADR 0027).
    // 47 since 0027: the review case's five keys — the link it conflicts with,
    // the holder and claimant, the assigned reviewer and the resolver.
    // 53 since 0029: `source_import_id` on country, region, city and district,
    // and the district's city and country (ADR 0032).
    // 57 since 0030: a journal's predecessor and reversal target, and a line's
    // journal and account (ADR 0029). All NO ACTION: posted money is never
    // deleted, so nothing cascades from it.
    // 61 since 0031: the city's governorate, and the governorate's region,
    // country and import (ADR 0034). All NO ACTION, like all reference geography.
    // 62 since 0032: four keys on `finance_document`, one on `finance_provider_event`.
    // Both together: 66.
    expect(keys.length, "no keys read: the gate would pass vacuously").toBe(66);
    const mismatches: string[] = [];
    for (const key of keys) {
      const declared = REFERENTIAL_ACTIONS[key.conname];
      if (!declared) {
        mismatches.push(`${key.conname}: the live schema declares it, this file does not`);
        continue;
      }
      const onDelete = ACTION_CODES[key.confdeltype] as ReferentialAction | undefined;
      const onUpdate = ACTION_CODES[key.confupdtype] as ReferentialAction | undefined;
      if (onDelete !== declared.onDelete) {
        mismatches.push(
          `${key.conname}: ON DELETE ${onDelete ?? key.confdeltype} in the schema, ${declared.onDelete} declared`,
        );
      }
      if (onUpdate !== declared.onUpdate) {
        mismatches.push(
          `${key.conname}: ON UPDATE ${onUpdate ?? key.confupdtype} in the schema, ${declared.onUpdate} declared`,
        );
      }
      // A non-default action the reference backend claims to model is the more
      // dangerous mistake of the two, because it reads as done. It is allowed
      // only as a named exception: the operations that reproduce it must exist
      // on a port, and the child table must be a delete path in its own right,
      // so the rows the database would remove are removed by code as well.
      if (declared.modelled && (declared.onDelete !== "no action" || declared.onUpdate !== "no action")) {
        const reproduced = declared.reproduced_by ?? [];
        const store = memoryPersistence(new FixedClock());
        const exposed = new Set(
          Object.values(store as unknown as Record<string, unknown>).flatMap((port) =>
            port && typeof port === "object" ? methodsOf(port) : [],
          ),
        );
        const missing = reproduced.filter((method) => !exposed.has(method));
        if (reproduced.length === 0) {
          mismatches.push(
            `${key.conname}: declared as modelled, but the reference backend models no ${declared.onDelete}/${declared.onUpdate}`,
          );
        } else if (missing.length > 0) {
          mismatches.push(
            `${key.conname}: claims ${declared.onDelete} is reproduced by ${missing.join(", ")}, which no port exposes`,
          );
        } else if (!deletableTables().includes(key.child)) {
          mismatches.push(
            `${key.conname}: the operation reproducing its ${declared.onDelete} removes rows from ${key.child}, which no delete path declares`,
          );
        }
      }
    }
    expect(
      mismatches,
      "a migration changed what the database does when a referenced row is deleted, and the reference backend has not been told",
    ).toEqual([]);
  });

  it("deletes only from tables whose delete the database would agree with", async () => {
    const { keys, triggers } = await catalog();
    const problems: string[] = [];
    for (const table of deletableTables()) {
      const asParent = keys.filter((key) => key.parent === table);
      const fires = triggers.filter((trigger) => trigger.relname === table).map((t) => t.tgname);
      // Deleting a *child* is referentially safe and needs no permission: the
      // row going away satisfies its own key and leaves nothing pointing at a
      // gap. Deleting a *parent* is the interesting case, and Postgres will
      // finish the job for it only if every key into it cascades. A `NO ACTION`
      // or `SET NULL` parent would either refuse the delete or leave children
      // the reference backend keeps — a divergence, not a delete.
      for (const key of asParent) {
        if (key.confdeltype !== "c") {
          problems.push(
            `${table}: a delete path deletes a parent of ${key.conname}, which does not cascade`,
          );
          continue;
        }
        // A cascade is only agreement if the port removes those children too,
        // on both backends. If it does not, the database would delete rows the
        // reference store kept, so the child has to be a declared delete path
        // in its own right.
        if (!deletableTables().includes(key.child)) {
          problems.push(
            `${table}: a delete path relies on ${key.conname} cascading into ${key.child}, which no delete path declares`,
          );
        }
      }
      if (fires.length) {
        problems.push(`${table}: a delete path deletes from a table with triggers ${fires.join(", ")}`);
      }
    }
    expect(
      problems,
      "a declared delete path now touches a table with a trigger, or a parent whose cascade the backends would not agree on, so the reason recorded for it in DELETE_PATHS is no longer true",
    ).toEqual([]);
    expect(deletableTables()).toEqual([
      "idempotency_key",
      "inbox",
      "rate_limit_counter",
      "trust_circle",
      "trust_circle_member",
      "trust_endorsement",
      "trust_relationship",
    ]);
  });
});


/**
 * The one delete a caller can reach, on both backends.
 *
 * Four gates above are structural: they say what cannot happen. This one says
 * what does happen, because the claim "the only reachable delete behaves the
 * same in both backends" is an outcome, and an outcome has to be run. If the
 * two ever disagree — a release that does not let the next attempt through, or
 * one that throws on an absent claim — a handler retried after a crash would
 * behave differently depending on which backend was configured, which is the
 * exact class of bug all five parity cycles exist to find.
 */
interface DeleteBackend {
  readonly name: string;
  open(): Promise<{ store: Persistence; close: () => Promise<void> }>;
}

const deleteBackends: DeleteBackend[] = [
  {
    name: "memory",
    async open() {
      return { store: memoryPersistence(new FixedClock()), async close() {} };
    },
  },
];

if (url) {
  deleteBackends.push({
    name: "postgres",
    async open() {
      const { Pool } = await import("pg");
      const pool = new Pool({ connectionString: url, max: 2 });
      return {
        store: postgresPersistence(pool as never, new FixedClock()),
        async close() {
          await pool.end();
        },
      };
    },
  });
}

describe.each(deleteBackends)("the reachable delete path on $name", (backend) => {
  /**
   * The exception in `trust_circle_member_circle_id_fkey`, exercised.
   *
   * The declaration says the cascade is modelled because `deleteCircle` removes
   * the seats itself. This is that claim as an outcome on both backends: the
   * circle and every seat in it are gone, and nothing the database would have
   * cascaded survives in the reference store.
   */
  it("removes a circle's seats with it, as the schema's cascade would", async () => {
    const { store, close } = await backend.open();
    try {
      const owner = await seedPrincipal(store);
      const guest = await seedPrincipal(store);
      const created = circle(owner.identityId);
      await store.trust.insertCircle(created, NO_SCOPE);
      await store.trust.putMember(circleMember(created.circle_id, guest.identityId), NO_SCOPE);
      expect(await store.trust.getMember(created.circle_id, guest.identityId)).toBeDefined();

      await store.trust.deleteCircle(created.circle_id, NO_SCOPE);

      expect(await store.trust.getCircle(created.circle_id)).toBeUndefined();
      expect(await store.trust.getMember(created.circle_id, guest.identityId)).toBeUndefined();
      expect(await store.trust.listMembers(created.circle_id)).toEqual([]);
    } finally {
      await close();
    }
  });

  it("lets the next attempt claim an event whose claim was released", async () => {
    const { store, close } = await backend.open();
    try {
      const consumer = `parity-${randomUUID()}`;
      const event = randomUUID();
      expect(await store.inbox.claim(consumer, event)).toBe(true);
      expect(await store.inbox.claim(consumer, event)).toBe(false);
      expect(await store.inbox.seen(consumer, event)).toBe(true);

      await store.inbox.release(consumer, event);

      // The row is gone, which is the point: a handler that failed has to be
      // able to run again, and the claim is what would stop it.
      expect(await store.inbox.seen(consumer, event)).toBe(false);
      expect(await store.inbox.claim(consumer, event)).toBe(true);
    } finally {
      await close();
    }
  });

  it("treats releasing a claim that does not exist as a no-op", async () => {
    const { store, close } = await backend.open();
    try {
      // Delivery is at-least-once and release is called from failure paths, so
      // a duplicate release is normal traffic rather than an error. Postgres
      // deletes zero rows; the reference backend must not throw where Postgres
      // shrugs.
      const consumer = `parity-${randomUUID()}`;
      const event = randomUUID();
      await store.inbox.release(consumer, event);
      await store.inbox.release(consumer, event);
      expect(await store.inbox.seen(consumer, event)).toBe(false);
      expect(await store.inbox.claim(consumer, event)).toBe(true);
    } finally {
      await close();
    }
  });
});
