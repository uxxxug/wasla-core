/**
 * Outbox relay entry, and nothing else.
 *
 * Separate from `server.ts` so the HTTP process does not drain the outbox
 * (H-4). Same refusal as the API: production without `DATABASE_URL` exits.
 */
import { ProductionWithoutDatabaseError } from "./platform/runtime/persistence.js";
import { startRelay } from "./platform/runtime/relay.js";

try {
  const running = startRelay();
  const shutdown = (signal: string) => {
    console.log(
      JSON.stringify({
        level: "info",
        component: "outbox-relay",
        message: `shutting down (${signal})`,
      }),
    );
    running
      .close()
      .then(() => process.exit(0))
      .catch((error: unknown) => {
        console.error(
          JSON.stringify({ level: "error", component: "outbox-relay", message: String(error) }),
        );
        process.exit(1);
      });
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
} catch (error: unknown) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(error instanceof ProductionWithoutDatabaseError ? error.exitCode : 1);
}
