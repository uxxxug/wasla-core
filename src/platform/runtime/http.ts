import { createServer, type Server } from "node:http";
import { createCoreApp } from "../../app.js";
import { openPersistence, type OpenedPersistence } from "./persistence.js";
import { parseTrustedProxies } from "../http/rate-limit.js";
import { parsePaymentsConfig } from "../../modules/payments/config.js";

export interface RunningHttp {
  port: number;
  persistence: "memory" | "postgres";
  close(): Promise<void>;
}

function log(component: string, message: string, extra: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ level: "info", component, message, ...extra }));
}

/**
 * The API process (H-1, H-4).
 *
 * Listens for HTTP and samples queue depth for `/metrics`. It does not drain
 * the outbox: that loop lives in the relay process, so a stuck drain cannot
 * stall readiness and a restart of one does not restart the other.
 */
export async function startHttp(env: NodeJS.ProcessEnv = process.env): Promise<RunningHttp> {
  const opened: OpenedPersistence = openPersistence(env, "http");
  // Parsed before anything listens: a live key or an unknown payments mode
  // refuses start-up (ADR 0029 §8). Unset means disabled.
  let payments;
  try {
    payments = parsePaymentsConfig(env);
  } catch (error) {
    await opened.close();
    throw error;
  }
  // CORE_TRUSTED_PROXIES: comma-separated addresses or CIDR ranges of the
  // reverse proxies in front of this process (F-RL-1). Unset means none: every
  // peer is limited by its own socket address and its forwarding headers are
  // ignored. Behind a platform proxy that is the wrong value: every client then
  // shares the proxy's address and one budget (docs/hosting-readiness.md).
  // An entry that is not an address or range refuses start-up.
  const trustedProxies = (env["CORE_TRUSTED_PROXIES"] ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  try {
    parseTrustedProxies(trustedProxies);
  } catch (error) {
    await opened.close();
    throw error;
  }
  const app = createCoreApp({ persistence: opened.persistence, payments, trustedProxies });
  if (trustedProxies.length > 0) {
    log("http", "forwarding headers trusted from configured proxies", { trusted_proxies: trustedProxies.length });
  }
  const port = Number(env["PORT"] ?? 8080);
  const sampleIntervalMs = Number(env["SAMPLE_INTERVAL_MS"] ?? 15_000);
  const server: Server = createServer(app.router.nodeListener());

  const sampleTimer = setInterval(() => {
    void app.depthSampler.sample().catch((err: unknown) => {
      console.error(
        JSON.stringify({ level: "error", component: "depth-sampler", message: String(err) }),
      );
    });
  }, sampleIntervalMs);
  void app.depthSampler.sample().catch(() => {});

  if (opened.persistence.kind === "memory") {
    log("http", "DATABASE_URL unset; in-memory persistence (not for production)", {
      persistence: "memory",
    });
  }

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(port, () => {
      server.off("error", onError);
      resolve();
    });
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    clearInterval(sampleTimer);
    await opened.close();
    throw new Error("http listener did not bind a TCP port");
  }

  log("http", `listening on ${address.port}`, { persistence: opened.persistence.kind, payments: payments.mode });

  return {
    port: address.port,
    persistence: opened.persistence.kind,
    async close() {
      clearInterval(sampleTimer);
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      await opened.close();
    },
  };
}
