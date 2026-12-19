/**
 * `POST /v1/identities` — concurrent first contact for one channel account,
 * exercised at the service boundary (`IdentityService.registerIdentity`).
 *
 * The promise: resolve-or-create is idempotent, so N simultaneous first
 * contacts with the same (channel_type, external_id) answer one identity and
 * one principal, exactly one of them with `created: true`, and none of them
 * with an error. Before Core #151 every losing request lost the unique key
 * `identity_link_channel_type_external_id_key` and answered 5xx; MARKET's
 * client counts each as a failure, and its circuit breaker opened on the
 * burst (MARKET core-e2e S18).
 *
 * The fix is Core #151 (merge de51944): the insert is serialised on the
 * advisory key `channel:<type>:<external_id>` and the link is re-read after
 * the lock. `tests/account-link-race.test.ts` covers the HTTP herd; this file
 * is carried over from the superseded Core #141 because it asserts what that
 * file does not on the reference store: the losers stage nothing and exactly
 * one `core.identity.verified` event is written. Measured: on the service
 * as it was before #151 (de51944^1) the burst test fails on memory and on
 * PostgreSQL; on de51944 it passes on both.
 *
 * Run on the reference store always, and on PostgreSQL when `DATABASE_URL` is
 * set, where the race is decided by the advisory lock and the unique key
 * rather than the event loop.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createCoreApp, type CoreApp } from "../src/app.js";
import { FixedClock } from "../src/platform/clock.js";
import {
  memoryPersistence,
  postgresPersistence,
  type Persistence,
} from "../src/platform/persistence/backends.js";

const url = process.env.DATABASE_URL;
const START = new Date("2026-12-14T18:00:00.000Z");
const TABLES = `identity_public_handle, session, principal, identity_link, identity,
  membership, outbox, inbox, audit_entry`;
const BURST = 8;

interface Backend {
  readonly name: string;
  readonly enabled: boolean;
  make(): Promise<{ core: CoreApp; store: Persistence }>;
  close(): Promise<void>;
}

let pool: import("pg").Pool | undefined;

const backends: Backend[] = [
  {
    name: "memory",
    enabled: true,
    async make() {
      const clock = new FixedClock(START);
      const store = memoryPersistence(clock);
      return { core: createCoreApp({ clock, persistence: store, rateLimit: false }), store };
    },
    async close() {},
  },
  {
    name: "postgres",
    enabled: Boolean(url),
    async make() {
      if (!pool) {
        const { Pool } = await import("pg");
        // Concurrent transactions must be open at once; a small pool would
        // serialise them in the client rather than in the database.
        pool = new Pool({ connectionString: url, max: BURST + 2 });
      }
      await pool.query(`truncate ${TABLES} restart identity cascade`);
      const clock = new FixedClock(START);
      const store = postgresPersistence(pool as never, clock);
      return { core: createCoreApp({ clock, persistence: store, rateLimit: false }), store };
    },
    async close() {
      await pool?.end();
      pool = undefined;
    },
  },
];

for (const backend of backends) {
  describe.skipIf(!backend.enabled)(`registerIdentity race on ${backend.name}`, () => {
    let core: CoreApp;
    let store: Persistence;

    beforeEach(async () => {
      ({ core, store } = await backend.make());
    });

    afterAll(async () => {
      await backend.close();
    });

    it("answers a burst of first contacts with one identity, one principal and one creation", async () => {
      const results = await Promise.allSettled(
        Array.from({ length: BURST }, (_, i) =>
          core.identity.registerIdentity({
            channel_type: "telegram",
            external_id: "990000001",
            correlation_id: `corr-race-${i}`,
            source_system: "wasla-market",
          }),
        ),
      );
      const rejected = results.filter((r) => r.status === "rejected");
      expect(rejected.map((r) => String((r as PromiseRejectedResult).reason))).toEqual([]);
      const values = results.map((r) => (r as PromiseFulfilledResult<Awaited<ReturnType<CoreApp["identity"]["registerIdentity"]>>>).value);

      expect(new Set(values.map((v) => v.identity.identity_id)).size).toBe(1);
      expect(new Set(values.map((v) => v.principal.principal_id)).size).toBe(1);
      expect(values.filter((v) => v.created)).toHaveLength(1);

      const identities = await store.identity.listIdentities();
      expect(identities).toHaveLength(1);
      expect(await store.identity.listLinksForIdentity(identities[0]!.identity_id)).toHaveLength(1);

      // One creation, one event: the losers wrote nothing.
      const verified = (await core.outbox.all()).filter((row) => row.event.event_type === "core.identity.verified");
      expect(verified).toHaveLength(1);
    });

    it("still refuses a malformed request rather than reading it as a lost race", async () => {
      await expect(
        core.identity.registerIdentity({ channel_type: "telegram", external_id: " ", correlation_id: "c" }),
      ).rejects.toBeTruthy();
    });
  });
}
