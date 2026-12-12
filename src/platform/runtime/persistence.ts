import { Pool } from "pg";
import { systemClock, type Clock } from "../clock.js";
import {
  memoryPersistence,
  postgresPersistence,
  type Persistence,
  type PostgresPool,
} from "../persistence/backends.js";

/**
 * Production refuses an in-memory process (H-1).
 *
 * Thrown rather than exited on, for the same reason the CLIs throw a usage
 * error: a test asserts the refusal without spawning a process, and only the
 * entry point turns it into an exit code.
 */
export class ProductionWithoutDatabaseError extends Error {
  readonly exitCode = 1;
  constructor() {
    super(
      "DATABASE_URL is required when NODE_ENV=production: CORE refuses to boot on in-memory persistence",
    );
    this.name = "ProductionWithoutDatabaseError";
  }
}

export interface OpenedPersistence {
  persistence: Persistence;
  /** Closes the pool this process opened. A no-op for the memory backend. */
  close(): Promise<void>;
}

/**
 * Which backend a process is allowed to boot.
 *
 * `DATABASE_URL` wins. Without it, production fails closed. Anything else
 * (local runs, `npm test`) keeps the memory backend so the suite stays
 * dependency-free.
 */
export function resolvePersistenceKind(env: NodeJS.ProcessEnv): Persistence["kind"] {
  const url = env["DATABASE_URL"]?.trim() ?? "";
  if (url !== "") return "postgres";
  if (env["NODE_ENV"] === "production") throw new ProductionWithoutDatabaseError();
  return "memory";
}

/**
 * Opens the one persistence bundle a process will use.
 *
 * The pool is constructed here, not inside `postgresPersistence`, for the
 * reason recorded on that function: the backend does not own a connection
 * string. Process entries are the callers that do.
 */
export function openPersistence(
  env: NodeJS.ProcessEnv,
  role: "http" | "relay" | "seed",
  clock: Clock = systemClock,
): OpenedPersistence {
  const kind = resolvePersistenceKind(env);
  if (kind === "memory") {
    return { persistence: memoryPersistence(clock), close: async () => {} };
  }
  const pool = new Pool({
    connectionString: env["DATABASE_URL"],
    application_name: env["PGAPPNAME"]?.trim() || `wasla-core-${role}`,
  });
  // An idle client that loses its connection (database restart, failover, an
  // administrator terminating it) is reported as an `error` event on the pool.
  // With no listener Node treats it as unhandled and kills the process, so one
  // database blip took down the API and the relay together. The pool already
  // discards the broken client and opens a new one on the next query; the
  // process only has to stay up and say what happened.
  pool.on("error", (error: Error) => {
    console.error(
      JSON.stringify({
        level: "error",
        component: "postgres-pool",
        role,
        message: error.message,
      }),
    );
  });
  return {
    persistence: postgresPersistence(pool as PostgresPool, clock),
    close: () => pool.end(),
  };
}
