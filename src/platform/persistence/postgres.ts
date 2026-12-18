import type { Pool, PoolClient, QueryResult, QueryResultRow } from "pg";
import {
  assertNotNested,
  insideTransaction,
  NO_SCOPE,
  type TransactionBoundary,
  type TransactionScope,
} from "./transaction.js";

/**
 * The narrow slice of `pg` the adapters actually use. Declaring it here keeps
 * every repository testable against a fake and stops `pg` types leaking into
 * module code.
 */
export interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<R>>;
}

/**
 * A client checked out of a pool. `pg.PoolClient` is one. The listener methods
 * are optional because a pool given as `PostgresPool` (backends.ts) promises
 * only `query` and `release`. A client without them is still released with
 * its failure, so the pool can retire it.
 */
export interface CheckedOutClient {
  query: Queryable["query"];
  release(error?: Error | boolean): void;
  on?(event: "error", listener: (error: Error) => void): unknown;
  removeListener?(event: "error", listener: (error: Error) => void): unknown;
}

/** The part of a pool a principal-scoped statement needs: one client per statement. */
export interface PrincipalPool {
  connect(): Promise<CheckedOutClient>;
}

/** A scope produced by `PgTransactionBoundary`: the client inside `BEGIN`. */
interface PgScope extends TransactionScope {
  readonly handle: PoolClient;
}

function isPgScope(scope: TransactionScope): scope is PgScope {
  const handle = scope.handle as { query?: unknown } | null;
  return handle !== null && typeof handle === "object" && typeof handle.query === "function";
}

/**
 * Picks what a statement runs on.
 *
 * A write inside a unit of work gets the scope, so it runs on the client that
 * holds the open transaction and commits with everything else. A read, or a
 * write deliberately outside a transaction, gets `NO_SCOPE` and runs on the
 * pool as its own autocommit statement.
 *
 * This is the single place where "did this write join the transaction?" is
 * decided, so it is the single place to audit.
 */
export function runner(pool: Queryable, scope: TransactionScope = NO_SCOPE): Queryable {
  return isPgScope(scope) ? scope.handle : pool;
}

/**
 * Guards a client for as long as it is checked out of the pool.
 *
 * The pool listens for `error` only on *idle* clients and removes that listener
 * at checkout. A checked-out client whose backend dies while no query is in
 * flight — an administrator terminating it, a server restart, an
 * `idle_in_transaction_session_timeout` while a decision awaits between two
 * statements — emits `error` with no listener, and Node kills the process.
 * Measured: `tests/account-link-race.test.ts` (holder whose connection dies)
 * crashed the worker with 57P01 before this guard existed.
 *
 * The listener records the failure instead, and `release` hands it to the
 * pool, which then destroys the client rather than lending it out again. A
 * failed `rollback` is treated the same way: a client whose transaction could
 * not be ended must never carry that transaction — and any
 * `pg_advisory_xact_lock` it holds — into the next checkout.
 */
function watchCheckedOut(client: CheckedOutClient): { fail(error: unknown): void; release(): void } {
  let broken: Error | undefined;
  const onError = (error: Error) => {
    broken ??= error;
  };
  client.on?.("error", onError);
  return {
    fail(error) {
      broken ??= error instanceof Error ? error : new Error(String(error));
    },
    release() {
      client.removeListener?.("error", onError);
      client.release(broken);
    },
  };
}

/**
 * Real transaction boundary: `BEGIN` on a dedicated client, `COMMIT` when the
 * work returns, `ROLLBACK` when it throws. The client is always released.
 *
 * Nesting is deliberately not supported. A nested `run` would need savepoints,
 * and no service needs them; making it explicit is better than pretending.
 */
export class PgTransactionBoundary implements TransactionBoundary {
  constructor(private readonly pool: Pool) {}

  async run<T>(work: (scope: TransactionScope) => Promise<T>): Promise<T> {
    // A nested run would take a *second* pooled connection and commit
    // independently while the outer transaction was still open.
    assertNotNested();
    const client = await this.pool.connect();
    const connection = watchCheckedOut(client);
    try {
      await client.query("begin");
      const result = await insideTransaction(() => work({ handle: client }));
      await client.query("commit");
      return result;
    } catch (error) {
      try {
        await client.query("rollback");
      } catch (rollbackError) {
        // The original error is the useful one to throw. The rollback's is kept
        // only to decide the client's fate below.
        connection.fail(rollbackError);
      }
      throw error;
    } finally {
      connection.release();
    }
  }
}

/**
 * A `Queryable` on which writing is impossible.
 *
 * Every statement runs inside `begin transaction read only`, so a write is
 * refused **by the database** with SQLSTATE 25006, not by a flag in application
 * code that a later edit could forget to check. That distinction is the whole
 * point: a dry-run that merely avoids calling the handlers is a promise, and a
 * dry-run whose connection cannot write is a proof. It is also why this is not
 * `PgTransactionBoundary` with an extra option — the guarantee has to hold for
 * statements issued outside any unit of work too, which is most reads.
 *
 * Read-only is per transaction rather than per session so the same pool is
 * shared with everything else: no second connection string, no second set of
 * credentials, and nothing to configure in the database for the guarantee to
 * hold.
 */
export class ReadOnlyQueryable implements Queryable {
  constructor(private readonly pool: Pool) {}

  async query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<R>> {
    const client = await this.pool.connect();
    const connection = watchCheckedOut(client);
    try {
      await client.query("begin transaction read only");
      const result = await client.query<R>(text, values as unknown[] | undefined);
      await client.query("commit");
      return result;
    } catch (error) {
      try {
        await client.query("rollback");
      } catch (rollbackError) {
        // The original error is the useful one; the rollback's only retires the client.
        connection.fail(rollbackError);
      }
      throw error;
    } finally {
      connection.release();
    }
  }
}

/**
 * The setting every row-level policy keyed on a principal reads (migration
 * 0035, RLS batch 1). Set with `set_config(..., true)`, which is
 * `SET LOCAL`: it lives until the end of the transaction it was set in and is
 * gone on the next checkout of the same pooled connection.
 */
export const PRINCIPAL_SETTING = "wasla.principal";

/**
 * A `Queryable` whose every statement runs as one principal, for tables whose
 * policies admit only that principal's rows.
 *
 * Each statement is its own transaction — `begin`, the setting, the statement,
 * `commit` — because a pooled connection is shared by every request and a
 * session-level `SET` would carry one caller's identity into the next caller's
 * query. `set_config` rather than `SET LOCAL` because `SET` takes no bind
 * parameter, and a principal spliced into SQL text is an injection point.
 *
 * An empty principal is refused before any connection is taken: the policy
 * compares against `current_setting(..., true)`, which is the empty string or
 * null when nothing is set, and no caller may be allowed to name that.
 */
export class PrincipalQueryable implements Queryable {
  constructor(
    private readonly pool: PrincipalPool,
    private readonly principal: string,
  ) {
    if (principal.length === 0) {
      throw new Error("a principal-scoped statement needs a principal; the empty string names nobody");
    }
  }

  async query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<R>> {
    const client = await this.pool.connect();
    const connection = watchCheckedOut(client);
    try {
      await client.query("begin");
      await client.query("select set_config($1, $2, true)", [PRINCIPAL_SETTING, this.principal]);
      const result = await client.query<R>(text, values as unknown[] | undefined);
      await client.query("commit");
      return result;
    } catch (error) {
      try {
        await client.query("rollback");
      } catch (rollbackError) {
        // The original error is the useful one; the rollback's only retires the client.
        connection.fail(rollbackError);
      }
      throw error;
    } finally {
      connection.release();
    }
  }
}

/** Timestamps cross the boundary as ISO strings, never as `Date`. */
export function iso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

/** Same, for a column the domain declares non-nullable. */
export function isoRequired(value: Date | string): string {
  const out = iso(value);
  if (out === null) throw new Error("expected a timestamp, received null");
  return out;
}
