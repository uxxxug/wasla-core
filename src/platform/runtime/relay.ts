import { createCoreApp } from "../../app.js";
import { channelsFromEnv } from "../../modules/notification/telegram-channel.js";
import { openPersistence } from "./persistence.js";

export interface RunningRelay {
  persistence: "memory" | "postgres";
  /** The background workers this process runs, by name. */
  workers: readonly RelayWorkerName[];
  /** Completed passes per worker since start. Exposed for the entry test. */
  passes(): Readonly<Record<RelayWorkerName, number>>;
  close(): Promise<void>;
}

/**
 * The four queues CORE owns, and the worker that empties each.
 *
 * Until 2026-12-04 this process ran only `outbox`. The other three were
 * constructed by `createCoreApp` and never driven by any production entry, so
 * on a deployed CORE:
 *  - an event MARKET or MOVE submitted to `POST /v1/events` was recorded and
 *    never handed to its consumer (`inbound_event` stayed `pending`);
 *  - a subscriber's `event_delivery` row was queued and never sent;
 *  - a notification row was queued and never dispatched.
 * Only the test suite drove them, by calling `drainOnce` itself.
 */
export type RelayWorkerName = "outbox" | "inbound" | "delivery" | "notification";

const INTERVAL_ENV: Record<RelayWorkerName, string> = {
  outbox: "OUTBOX_RELAY_INTERVAL_MS",
  inbound: "INBOUND_DISPATCH_INTERVAL_MS",
  delivery: "EVENT_DELIVERY_INTERVAL_MS",
  notification: "NOTIFICATION_DISPATCH_INTERVAL_MS",
};

/**
 * The relay process (H-4): every queue drain, none of the HTTP.
 *
 * Same database as the API, separate process. No HTTP listener: probes and
 * `/metrics` stay on the API, which reads queue depth from the same tables.
 *
 * Each worker is a self-scheduling loop rather than a `setInterval`: the next
 * pass is scheduled only after the previous one settled, so a slow pass (a
 * subscriber timing out, a database failover) can never stack concurrent
 * passes of the same worker inside one process. Concurrency across processes
 * is already safe — every store claims rows with a lease and a fencing token.
 * A pass that throws is logged and retried on the next tick; it never stops
 * the loop and never takes the other workers with it.
 */
export function startRelay(env: NodeJS.ProcessEnv = process.env): RunningRelay {
  const opened = openPersistence(env, "relay");
  const channels = channelsFromEnv(env);
  const app = createCoreApp({ persistence: opened.persistence, channels });

  const drains: Record<RelayWorkerName, () => Promise<unknown>> = {
    outbox: () => app.publisher.drainOnce(),
    inbound: () => app.dispatcher.drainOnce(),
    delivery: () => app.deliveries.drainOnce(),
    notification: () => app.notificationDispatcher.drainOnce(),
  };
  const workers = Object.keys(drains) as RelayWorkerName[];
  const passes: Record<RelayWorkerName, number> = {
    outbox: 0,
    inbound: 0,
    delivery: 0,
    notification: 0,
  };
  const timers = new Map<RelayWorkerName, NodeJS.Timeout>();
  // One pass at most per worker: the one currently running, if any.
  const running: Partial<Record<RelayWorkerName, Promise<unknown>>> = {};
  let stopped = false;

  const schedule = (name: RelayWorkerName, intervalMs: number) => {
    if (stopped) return;
    timers.set(
      name,
      setTimeout(() => {
        const pass = drains[name]()
          .catch((err: unknown) => {
            console.error(
              JSON.stringify({
                level: "error",
                component: "relay",
                worker: name,
                message: err instanceof Error ? err.message : String(err),
              }),
            );
          })
          .finally(() => {
            passes[name] += 1;
            running[name] = undefined;
            schedule(name, intervalMs);
          });
        running[name] = pass;
      }, intervalMs),
    );
  };

  const intervals: Record<string, number> = {};
  for (const name of workers) {
    const raw = Number(env[INTERVAL_ENV[name]] ?? env["OUTBOX_RELAY_INTERVAL_MS"] ?? 1000);
    const intervalMs = Number.isFinite(raw) && raw > 0 ? raw : 1000;
    intervals[name] = intervalMs;
    schedule(name, intervalMs);
  }

  console.log(
    JSON.stringify({
      level: "info",
      component: "relay",
      message: "relay started",
      persistence: opened.persistence.kind,
      workers,
      intervals_ms: intervals,
      notification_channels: channels.map((c) => c.channel),
    }),
  );

  return {
    persistence: opened.persistence.kind,
    workers,
    passes: () => ({ ...passes }),
    async close() {
      stopped = true;
      for (const timer of timers.values()) clearTimeout(timer);
      await Promise.allSettled(Object.values(running));
      await opened.close();
    },
  };
}
