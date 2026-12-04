import { createCoreApp } from "../../app.js";
import { openPersistence } from "./persistence.js";

export interface RunningRelay {
  persistence: "memory" | "postgres";
  close(): Promise<void>;
}

/**
 * The outbox relay process (H-4).
 *
 * Same database as the API, separate process, as `server.ts` used to promise
 * and not do. No HTTP listener: probes and `/metrics` stay on the API, which
 * is also why the depth sampler is not here.
 */
export function startRelay(env: NodeJS.ProcessEnv = process.env): RunningRelay {
  const opened = openPersistence(env, "relay");
  const app = createCoreApp({ persistence: opened.persistence });
  const relayIntervalMs = Number(env["OUTBOX_RELAY_INTERVAL_MS"] ?? 1000);
  const relay = setInterval(() => {
    void app.publisher.drainOnce().catch((err: unknown) => {
      console.error(
        JSON.stringify({ level: "error", component: "outbox-relay", message: String(err) }),
      );
    });
  }, relayIntervalMs);

  console.log(
    JSON.stringify({
      level: "info",
      component: "outbox-relay",
      message: "relay started",
      persistence: opened.persistence.kind,
      interval_ms: relayIntervalMs,
    }),
  );

  return {
    persistence: opened.persistence.kind,
    async close() {
      clearInterval(relay);
      await opened.close();
    },
  };
}
