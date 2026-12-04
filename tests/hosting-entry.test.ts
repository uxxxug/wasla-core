/**
 * Production entry (H-1…H-4).
 *
 * The memory cases run in the dependency-free pass. The Postgres case is
 * skipped without `DATABASE_URL` and runs in the database CI job, which is the
 * check D-0 names: `/ready` reports `"persistence":"postgres"`.
 */
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  ProductionWithoutDatabaseError,
  resolvePersistenceKind,
} from "../src/platform/runtime/persistence.js";
import { startHttp, type RunningHttp } from "../src/platform/runtime/http.js";
import { startRelay, type RunningRelay } from "../src/platform/runtime/relay.js";

const DATABASE_URL = process.env["DATABASE_URL"];
const open: Array<() => Promise<void>> = [];

afterEach(async () => {
  const closing = open.splice(0);
  for (const close of closing) await close();
});

describe("production persistence selection", () => {
  it("uses memory only outside production when DATABASE_URL is unset", () => {
    expect(resolvePersistenceKind({})).toBe("memory");
  });

  it("uses postgres whenever DATABASE_URL is set", () => {
    expect(resolvePersistenceKind({ DATABASE_URL: "postgres://core@db/core" })).toBe("postgres");
  });

  it("refuses to boot production on memory", () => {
    expect(() => resolvePersistenceKind({ NODE_ENV: "production" })).toThrow(
      ProductionWithoutDatabaseError,
    );
  });

  it("the HTTP process does not drain the outbox, and the relay does not listen", () => {
    const http = readFileSync(new URL("../src/platform/runtime/http.ts", import.meta.url), "utf8");
    const relay = readFileSync(new URL("../src/platform/runtime/relay.ts", import.meta.url), "utf8");
    const server = readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
    expect(http).not.toContain("drainOnce");
    expect(server).not.toContain("drainOnce");
    expect(server).not.toContain("startRelay");
    expect(relay).toContain("drainOnce");
    expect(relay).not.toContain("createServer");
  });
});

describe("HTTP entry", () => {
  it("answers /health and reports memory when no database is configured", async () => {
    const running = await startHttp({ PORT: "0" });
    open.push(() => running.close());
    expect(running.persistence).toBe("memory");
    const health = await fetch(`http://127.0.0.1:${running.port}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: "ok" });
    const ready = await fetch(`http://127.0.0.1:${running.port}/ready`);
    expect(ready.status).toBe(200);
    expect(await ready.json()).toMatchObject({ status: "ready", persistence: "memory" });
  });

  it("rejects a production boot with no DATABASE_URL before listening", async () => {
    await expect(startHttp({ NODE_ENV: "production", PORT: "0" })).rejects.toBeInstanceOf(
      ProductionWithoutDatabaseError,
    );
  });
});

describe("relay entry", () => {
  it("starts on memory outside production and stops cleanly", async () => {
    const running: RunningRelay = startRelay({});
    open.push(() => running.close());
    expect(running.persistence).toBe("memory");
  });

  it("rejects a production boot with no DATABASE_URL", () => {
    expect(() => startRelay({ NODE_ENV: "production" })).toThrow(ProductionWithoutDatabaseError);
  });
});

describe.skipIf(!DATABASE_URL)("HTTP entry against PostgreSQL", () => {
  it("reports postgres from /ready", async () => {
    const running: RunningHttp = await startHttp({
      DATABASE_URL,
      PORT: "0",
      SAMPLE_INTERVAL_MS: "60000",
    });
    open.push(() => running.close());
    expect(running.persistence).toBe("postgres");
    const ready = await fetch(`http://127.0.0.1:${running.port}/ready`);
    expect(ready.status).toBe(200);
    const body = (await ready.json()) as { status: string; persistence: string; outbox_pending: number };
    expect(body).toMatchObject({ status: "ready", persistence: "postgres" });
    expect(typeof body.outbox_pending).toBe("number");
  });
});
