/**
 * The relay process drives every queue CORE owns (2026-12-04).
 *
 * Before this change `startRelay` drained only the outbox: an inbound event was
 * recorded and never dispatched, a subscriber delivery was queued and never
 * sent, a notification was queued and never handed to a channel. These cases
 * run the real entry against PostgreSQL and observe the effect from outside the
 * process — a subscriber receiving the signed POST — rather than asserting on a
 * method call.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { createCoreApp } from "../src/app.js";
import { postgresPersistence, type PostgresPool } from "../src/platform/persistence/backends.js";
import { systemClock } from "../src/platform/clock.js";
import { startRelay, type RunningRelay } from "../src/platform/runtime/relay.js";
import { TelegramBotChannel, channelsFromEnv } from "../src/modules/notification/telegram-channel.js";
import { verifyBody } from "../src/platform/eventing/delivery.js";

const DATABASE_URL = process.env["DATABASE_URL"];
const open: Array<() => Promise<void>> = [];

afterEach(async () => {
  const closing = open.splice(0);
  for (const close of closing.reverse()) await close();
});

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until<T>(probe: () => T | undefined | Promise<T | undefined>, ms = 10_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await pause(50);
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => resolve(data));
  });
}

describe("relay worker set", () => {
  it("runs all four workers in memory", async () => {
    const running: RunningRelay = startRelay({ OUTBOX_RELAY_INTERVAL_MS: "20" });
    open.push(() => running.close());
    expect([...running.workers].sort()).toEqual(["delivery", "inbound", "notification", "outbox"]);
    await until(() => {
      const p = running.passes();
      return Object.values(p).every((n) => n >= 2) ? p : undefined;
    });
  });

  it("wires no notification channel without a token, and Telegram with one", () => {
    expect(channelsFromEnv({})).toEqual([]);
    const channels = channelsFromEnv({ TELEGRAM_BOT_TOKEN: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ_abc" });
    expect(channels.map((c) => c.channel)).toEqual(["telegram"]);
  });
});

describe("Telegram channel outcome mapping", () => {
  const message = {
    notification_id: randomUUID(),
    channel: "telegram" as const,
    address: "42",
    template: "fulfillment.dispatched" as never,
    subject: null,
    body: "Your order is on its way",
    data: {},
    idempotency_key: randomUUID(),
    attempt: 1,
  };
  const token = "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ_abc";
  const reply = (status: number, body: unknown) =>
    (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

  it("accepted on ok", async () => {
    const channel = new TelegramBotChannel(token, "https://tg.test", 1000, reply(200, { ok: true, result: { message_id: 7 } }));
    expect(await channel.send(message)).toEqual({ outcome: "accepted", provider_message_id: "7" });
  });
  it("retryable with the provider's delay on 429", async () => {
    const channel = new TelegramBotChannel(token, "https://tg.test", 1000, reply(429, { ok: false, description: "Too Many Requests", parameters: { retry_after: 3 } }));
    expect(await channel.send(message)).toMatchObject({ outcome: "retryable", retry_after_ms: 3000 });
  });
  it("retryable on 5xx and on network failure", async () => {
    expect(await new TelegramBotChannel(token, "https://tg.test", 1000, reply(502, {})).send(message)).toMatchObject({ outcome: "retryable" });
    const broken = (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch;
    expect(await new TelegramBotChannel(token, "https://tg.test", 1000, broken).send(message)).toMatchObject({ outcome: "retryable" });
  });
  it("permanent when the user blocked the bot, and never leaks the token", async () => {
    const result = await new TelegramBotChannel(token, "https://tg.test", 1000, reply(403, { ok: false, description: `Forbidden: bot${token} was blocked by the user` })).send(message);
    expect(result.outcome).toBe("permanent");
    expect(JSON.stringify(result)).not.toContain(token);
  });
  it("refuses a malformed token at construction", () => {
    expect(() => new TelegramBotChannel("not-a-token")).toThrow();
  });
});

describe.skipIf(!DATABASE_URL)("relay against PostgreSQL delivers to a real subscriber", () => {
  it("an event committed by the API process reaches the subscriber, signed, and only once", async () => {
    const received: Array<{ eventId: string; attempt: string; body: string; signature: string }> = [];
    const server: Server = createServer(async (req, res) => {
      const body = await readBody(req);
      received.push({
        eventId: String(req.headers["x-wasla-event-id"]),
        attempt: String(req.headers["x-wasla-delivery-attempt"]),
        signature: String(req.headers["x-wasla-signature"]),
        body,
      });
      res.writeHead(204).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    open.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as { port: number }).port;

    // The "API side": its own pool, its own app instance, the same database.
    const pool = new Pool({ connectionString: DATABASE_URL });
    open.push(() => pool.end());
    const api = createCoreApp({ persistence: postgresPersistence(pool as unknown as PostgresPool, systemClock) });

    const subscriber = `relay-test-${randomUUID()}`;
    const secret = "s".repeat(40);
    // Written straight to the store: the registry refuses plain http by design,
    // and a TLS listener here would test Node's TLS, not the relay.
    await pool.query(
      `INSERT INTO event_subscription (subscription_id, subscriber, event_type, endpoint_url, signing_secret, active, created_at)
       VALUES ($1, $2, 'core.identity.verified', $3, $4, true, now())`,
      [randomUUID(), subscriber, `http://127.0.0.1:${port}/core-events`, secret],
    );

    const registered = await api.identity.registerIdentity({
      channel_type: "telegram",
      external_id: `relay-${randomUUID()}`,
      correlation_id: `relay-test-${randomUUID()}`,
    });
    expect(registered.created).toBe(true);

    const relay = startRelay({ DATABASE_URL, OUTBOX_RELAY_INTERVAL_MS: "50", PGAPPNAME: `relay-test-${process.pid}` });
    open.push(() => relay.close());

    const hit = await until(() =>
      received.find((r) => {
        try {
          return (JSON.parse(r.body) as { payload?: { identity_id?: string } }).payload?.identity_id ===
            registered.identity.identity_id;
        } catch {
          return false;
        }
      }),
    );
    expect(verifyBody(secret, hit.body, hit.signature)).toBe(true);
    expect(hit.attempt).toBe("1");

    // The delivery row is closed, so further passes send nothing more.
    await pause(400);
    expect(received.filter((r) => r.eventId === hit.eventId)).toHaveLength(1);
    const rows = await pool.query(
      `SELECT d.status FROM event_delivery d JOIN event_subscription s USING (subscription_id)
        WHERE d.event_id = $1 AND s.subscriber = $2`,
      [hit.eventId, subscriber],
    );
    expect(rows.rows).toEqual([{ status: "delivered" }]);
  });
});
