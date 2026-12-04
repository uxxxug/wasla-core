/**
 * API process entry, and nothing else.
 *
 * Importing the starter from a test must not listen, so this file only runs.
 * Configuration comes from the environment. `NODE_ENV=production` without
 * `DATABASE_URL` exits: an in-memory production process would report ready
 * and then forget every write (H-1).
 */
import { ProductionWithoutDatabaseError } from "./platform/runtime/persistence.js";
import { startHttp } from "./platform/runtime/http.js";

startHttp()
  .then((running) => {
    const shutdown = (signal: string) => {
      console.log(
        JSON.stringify({ level: "info", component: "http", message: `shutting down (${signal})` }),
      );
      running
        .close()
        .then(() => process.exit(0))
        .catch((error: unknown) => {
          console.error(
            JSON.stringify({ level: "error", component: "http", message: String(error) }),
          );
          process.exit(1);
        });
    };
    process.on("SIGTERM", () => shutdown("SIGTERM"));
    process.on("SIGINT", () => shutdown("SIGINT"));
  })
  .catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(error instanceof ProductionWithoutDatabaseError ? error.exitCode : 1);
  });
