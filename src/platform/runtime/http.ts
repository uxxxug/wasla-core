import { createServer, type Server } from "node:http";
import { createCoreApp } from "../../app.js";
import { openPersistence, type OpenedPersistence } from "./persistence.js";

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
  const app = createCoreApp({ persistence: opened.persistence });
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

  log("http", `listening on ${address.port}`, { persistence: opened.persistence.kind });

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
