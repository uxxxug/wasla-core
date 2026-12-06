/**
 * `core.identity.linked` — the return half of the MOVE identity link
 * (ADR 0024, owner decision D-2 = option A).
 *
 * The promise measured here: CORE answers a link it applied, exactly when it
 * applied it, and never answers one it refused. The answer is written to the
 * outbox in the same transaction as the person, MOVE's key and the Wasla ID,
 * so every case below is one of the ways the two could be separated — an
 * answer without a link (rollback), a link without an answer, an answer to a
 * refusal (409), a second person from a concurrent delivery, two MOVE users
 * answered with one CORE identity (a silent merge, policy B-2).
 *
 * Run on the reference store always, and on PostgreSQL when `DATABASE_URL` is
 * set, where the races are decided by the unique keys rather than by the
 * event loop.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createCoreApp, type CoreApp } from "../src/app.js";
import { FixedClock } from "../src/platform/clock.js";
import { makeEvent, type EventEnvelope } from "../src/platform/eventing/envelope.js";
import {
  memoryPersistence,
  postgresPersistence,
  type Persistence,
} from "../src/platform/persistence/backends.js";
import { NO_SCOPE } from "../src/platform/persistence/transaction.js";
import { payloadErrors } from "./support/event-schemas.js";

const url = process.env.DATABASE_URL;
const START = new Date("2026-12-06T09:00:00.000Z");
const CODE = "WSL-7Q2M-9XKD-E";
const OTHER_CODE = "WSL-0Q2M-9XKD-N";

const TABLES = `identity_public_handle, session, principal, identity_link, identity,
  membership, outbox, inbox, audit_entry`;

function linked(
  overrides: Partial<{
    legacy_id: string;
    external_id: string;
    wasla_code: string | null;
    event_id: string;
  }> = {},
): EventEnvelope {
  const legacy = overrides.legacy_id ?? "move-user-4711";
  const event = makeEvent({
    event_type: "move.identity.linked",
    version: 1,
    producer: "wasla-move",
    occurred_at: START,
    correlation_id: "corr-return",
    entity_type: "identity",
    entity_id: legacy,
    payload: {
      legacy_id: legacy,
      channel_type: "telegram",
      external_id: overrides.external_id ?? "812345678",
      display_name: null,
      wasla_code: overrides.wasla_code === undefined ? CODE : overrides.wasla_code,
      linked_at: "2026-12-06T08:59:00.000Z",
    },
  });
  return overrides.event_id === undefined ? event : { ...event, event_id: overrides.event_id };
}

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
        // Two transactions open at once in the race test; a pool of one would
        // serialise them in the client rather than in the database.
        pool = new Pool({ connectionString: url, max: 8 });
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

async function answers(core: CoreApp): Promise<EventEnvelope[]> {
  return (await core.outbox.all())
    .map((row) => row.event)
    .filter((event) => event.event_type === "core.identity.linked");
}

for (const backend of backends) {
  describe.skipIf(!backend.enabled)(`core.identity.linked on ${backend.name}`, () => {
    let core: CoreApp;
    let store: Persistence;

    beforeEach(async () => {
      ({ core, store } = await backend.make());
    });

    afterAll(async () => {
      await backend.close();
    });

    it("answers an applied link once, in the published shape, caused by the inbound event", async () => {
      const inbound = linked();
      await core.bus.publish(inbound);

      const [identity] = await store.identity.listIdentities();
      const sent = await answers(core);
      expect(sent).toHaveLength(1);
      const answer = sent[0]!;
      expect(answer.producer).toBe("wasla-core");
      expect(answer.version).toBe(1);
      expect(answer.entity_type).toBe("identity");
      expect(answer.entity_id).toBe(identity!.identity_id);
      expect(answer.causation_id).toBe(inbound.event_id);
      expect(answer.correlation_id).toBe(inbound.correlation_id);
      expect(answer.payload).toEqual({
        identity_id: identity!.identity_id,
        legacy_id: "move-user-4711",
        channel_type: "telegram",
        external_id: "812345678",
        wasla_code: CODE,
        identity_created: true,
        linked_at: START.toISOString(),
      });
      expect(payloadErrors("core.identity.linked", answer.payload as Record<string, unknown>)).toEqual([]);
    });

    it("publishes nothing new for a re-delivery of the same event_id", async () => {
      const inbound = linked();
      await core.bus.publish(inbound);
      await core.bus.publish(inbound);
      await core.bus.publish({ ...inbound });

      expect(await store.identity.listIdentities()).toHaveLength(1);
      expect(await answers(core)).toHaveLength(1);
    });

    it("answers a new event_id for an existing link again, with the same identity and no new writes", async () => {
      const first = linked();
      const second = linked();
      await core.bus.publish(first);
      const auditsBefore = (await store.audit.entries()).length;
      await core.bus.publish(second);

      // The clock is fixed, so the outbox order is not the commit order; each
      // answer is found by the inbound event it names as its cause.
      const sent = await answers(core);
      expect(sent).toHaveLength(2);
      const original = sent.find((a) => a.causation_id === first.event_id)!;
      const again = sent.find((a) => a.causation_id === second.event_id)!;
      expect(original.payload).toMatchObject({ identity_created: true });
      expect(again.payload).toMatchObject({
        identity_id: (original.payload as { identity_id: string }).identity_id,
        wasla_code: CODE,
        identity_created: false,
      });
      expect(await store.identity.listIdentities()).toHaveLength(1);
      // The reconciliation answer changes nothing: no audit for a write that
      // did not happen, no second core.identity.verified.
      expect((await store.audit.entries()).length).toBe(auditsBefore);
      const verified = (await core.outbox.all()).filter(
        (row) => row.event.event_type === "core.identity.verified",
      );
      expect(verified).toHaveLength(1);
    });

    it("publishes nothing when the code belongs to another identity (409)", async () => {
      await core.bus.publish(linked());
      await expect(
        core.identity.consumeIdentityLinked(
          linked({ legacy_id: "move-user-9999", external_id: "812345999" }),
        ),
      ).rejects.toMatchObject({ code: "conflict" });

      expect(await answers(core)).toHaveLength(1);
      expect(await store.identity.listIdentities()).toHaveLength(1);
    });

    it("publishes nothing when the person already carries a different code (409)", async () => {
      await core.bus.publish(linked());
      await expect(
        core.identity.consumeIdentityLinked(linked({ wasla_code: OTHER_CODE })),
      ).rejects.toMatchObject({ code: "conflict" });
      expect(await answers(core)).toHaveLength(1);
    });

    it("refuses a channel that already answers to a different MOVE user instead of merging them", async () => {
      await core.bus.publish(linked());
      await expect(
        core.identity.consumeIdentityLinked(linked({ legacy_id: "move-user-5000", wasla_code: null })),
      ).rejects.toMatchObject({ code: "conflict" });

      expect(await answers(core)).toHaveLength(1);
      const [identity] = await store.identity.listIdentities();
      expect(identity!.legacy_id).toBe("move-user-4711");
    });

    it("publishes nothing for a malformed code", async () => {
      await expect(
        core.identity.consumeIdentityLinked(linked({ wasla_code: "WSL-7Q2M-9XKD-4" })),
      ).rejects.toMatchObject({ code: "invalid_request" });
      expect(await answers(core)).toHaveLength(0);
      expect(await store.identity.listIdentities()).toHaveLength(0);
    });

    it("answers a person CORE met first, adopting MOVE's key in the same transaction", async () => {
      const first = await core.identity.registerIdentity({
        channel_type: "telegram",
        external_id: "812345678",
        correlation_id: "corr-first",
      });
      await core.bus.publish(linked());

      const identity = await store.identity.getIdentity(first.identity.identity_id);
      expect(identity?.legacy_id).toBe("move-user-4711");
      expect(identity?.source_system).toBe("wasla-move");
      const sent = await answers(core);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.payload).toMatchObject({
        identity_id: first.identity.identity_id,
        identity_created: false,
        wasla_code: CODE,
      });
    });

    it("rolls the whole link back when the answer cannot be written", async () => {
      const append = store.outbox.append.bind(store.outbox);
      store.outbox.append = async (event, scope) => {
        if (event.event_type === "core.identity.linked") throw new Error("outbox unavailable");
        return append(event, scope);
      };
      try {
        await expect(core.identity.consumeIdentityLinked(linked())).rejects.toThrow(
          "outbox unavailable",
        );
      } finally {
        store.outbox.append = append;
      }

      // No person, no code, no verified event, no audit: the link and its
      // answer are one commit, so neither exists without the other.
      expect(await store.identity.listIdentities()).toHaveLength(0);
      expect(await store.identity.findPublicHandleByCode(CODE)).toBeUndefined();
      expect(await core.outbox.all()).toHaveLength(0);
      expect(
        (await store.audit.entries()).filter((entry) => entry.action.startsWith("identity.")),
      ).toHaveLength(0);

      // And the retry that at-least-once delivery will make succeeds whole.
      await core.identity.consumeIdentityLinked(linked());
      expect(await store.identity.listIdentities()).toHaveLength(1);
      expect(await answers(core)).toHaveLength(1);
    });

    it("resolves concurrent deliveries of one new link to one person and one answered identity", async () => {
      const results = await Promise.allSettled([
        core.identity.consumeIdentityLinked(linked()),
        core.identity.consumeIdentityLinked(linked()),
        core.identity.consumeIdentityLinked(linked()),
      ]);
      for (const result of results) expect(result.status).toBe("fulfilled");

      const identities = await store.identity.listIdentities();
      expect(identities).toHaveLength(1);
      expect(await store.identity.listLinksForIdentity(identities[0]!.identity_id)).toHaveLength(1);
      expect((await store.identity.getPublicHandle(identities[0]!.identity_id))?.wasla_code).toBe(CODE);

      const sent = await answers(core);
      expect(sent).toHaveLength(3);
      for (const answer of sent) {
        expect((answer.payload as { identity_id: string }).identity_id).toBe(identities[0]!.identity_id);
      }
      // Exactly one of them created the person.
      expect(sent.filter((a) => (a.payload as { identity_created: boolean }).identity_created)).toHaveLength(1);
    });

    it("answers concurrent re-deliveries that carry different event_ids without a second person", async () => {
      // At-least-once delivery does not promise one event_id per link: MOVE's
      // reconciliation sends the same link under new ids. Five of them land at
      // once, so the inbox cannot serialise them and every one of them competes
      // for the same person, key and code.
      const results = await Promise.allSettled([
        core.identity.consumeIdentityLinked(linked({ event_id: "evt-a" })),
        core.identity.consumeIdentityLinked(linked({ event_id: "evt-b" })),
        core.identity.consumeIdentityLinked(linked({ event_id: "evt-c" })),
        core.identity.consumeIdentityLinked(linked({ event_id: "evt-d" })),
        core.identity.consumeIdentityLinked(linked({ event_id: "evt-e" })),
      ]);
      const rejected = results.filter((result) => result.status === "rejected");
      expect(rejected.map((r) => (r as PromiseRejectedResult).reason)).toEqual([]);

      const identities = await store.identity.listIdentities();
      expect(identities).toHaveLength(1);
      expect(await store.identity.listLinksForIdentity(identities[0]!.identity_id)).toHaveLength(1);
      expect((await store.identity.getPublicHandle(identities[0]!.identity_id))?.wasla_code).toBe(CODE);
      expect(await store.identity.findPublicHandleByCode(CODE)).toMatchObject({
        identity_id: identities[0]!.identity_id,
      });

      // One answer per delivery, all naming the person that exists, one creation.
      const sent = await answers(core);
      expect(sent).toHaveLength(5);
      for (const answer of sent) {
        expect((answer.payload as { identity_id: string }).identity_id).toBe(identities[0]!.identity_id);
        expect((answer.payload as { wasla_code: string }).wasla_code).toBe(CODE);
      }
      expect(sent.filter((a) => (a.payload as { identity_created: boolean }).identity_created)).toHaveLength(1);
    });

    it("still refuses a code that belongs to another person while a link is racing", async () => {
      // The raced-link retry must not turn a real merge conflict into an answer:
      // a different person already owns this code, so every concurrent delivery
      // of the link is refused and none of them creates a second person.
      await core.identity.registerIdentity({
        channel_type: "phone",
        external_id: "+966500000001",
        correlation_id: "corr-owner",
      });
      const owner = (await store.identity.listIdentities())[0]!;
      await store.identity.insertPublicHandle(
        {
          identity_id: owner.identity_id,
          wasla_code: CODE,
          qr_token_version: 1,
          qr_rotated_at: null,
          created_at: START.toISOString(),
        },
        NO_SCOPE,
      );

      const results = await Promise.allSettled([
        core.identity.consumeIdentityLinked(linked()),
        core.identity.consumeIdentityLinked(linked()),
        core.identity.consumeIdentityLinked(linked()),
      ]);
      for (const result of results) {
        expect(result.status).toBe("rejected");
        expect((result as PromiseRejectedResult).reason).toMatchObject({ status: 409 });
      }

      // No second person, no link, and no answer to a refused link.
      expect(await store.identity.listIdentities()).toHaveLength(1);
      expect(await store.identity.findLink("telegram", "812345678")).toBeUndefined();
      expect(await answers(core)).toHaveLength(0);
    });
  });
}
