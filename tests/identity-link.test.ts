/**
 * `move.identity.linked` — stage I1 of ADR 0339.
 *
 * What is measured here is the promise the link exists to keep: a person MOVE
 * already knows becomes the same person in CORE, and the `WSL-` code they
 * already hold survives the link unchanged. Every case below is a way that
 * promise can be broken — a second person created by re-delivery, a code
 * reissued onto the wrong identity, a malformed code stored because it looked
 * close enough — and each one is refused rather than repaired silently.
 */
import { describe, expect, it } from "vitest";
import { createCoreApp } from "../src/app.js";
import { FixedClock } from "../src/platform/clock.js";
import { memoryPersistence } from "../src/platform/persistence/backends.js";
import { makeEvent } from "../src/platform/eventing/envelope.js";

const START = new Date("2026-12-04T09:00:00.000Z");
const CODE = "WSL-7Q2M-9XKD-E";

function linked(
  overrides: Partial<{
    legacy_id: string;
    channel_type: string;
    external_id: string;
    display_name: string | null;
    wasla_code: string | null;
    linked_at: string;
    event_id: string;
  }> = {},
) {
  const payload = {
    legacy_id: overrides.legacy_id ?? "move-user-4711",
    channel_type: overrides.channel_type ?? "telegram",
    external_id: overrides.external_id ?? "812345678",
    ...(overrides.display_name === undefined ? { display_name: "سالم" } : { display_name: overrides.display_name }),
    ...(overrides.wasla_code === undefined ? { wasla_code: CODE } : { wasla_code: overrides.wasla_code }),
    linked_at: overrides.linked_at ?? "2026-12-04T08:59:00.000Z",
  };
  const event = makeEvent({
    event_type: "move.identity.linked",
    version: 1,
    producer: "wasla-move",
    occurred_at: START,
    correlation_id: "corr-link",
    entity_type: "identity",
    entity_id: overrides.legacy_id ?? "move-user-4711",
    payload,
  });
  return overrides.event_id === undefined ? event : { ...event, event_id: overrides.event_id };
}

async function app() {
  const clock = new FixedClock(START);
  const store = memoryPersistence(clock);
  const core = createCoreApp({ clock, persistence: store, rateLimit: false });
  return { core, store };
}

describe("move.identity.linked", () => {
  it("creates one identity linked back to MOVE and records the code unchanged", async () => {
    const { core, store } = await app();
    await core.bus.publish(linked());

    const identities = await store.identity.listIdentities();
    expect(identities).toHaveLength(1);
    const identity = identities[0]!;
    expect(identity.source_system).toBe("wasla-move");
    expect(identity.legacy_id).toBe("move-user-4711");

    const handle = await store.identity.getPublicHandle(identity.identity_id);
    expect(handle?.wasla_code).toBe(CODE);
    expect(handle?.qr_token_version).toBe(1);

    const links = await store.identity.listLinksForIdentity(identity.identity_id);
    expect(links).toHaveLength(1);
    expect(links[0]!.channel_type).toBe("telegram");
    expect(links[0]!.external_id).toBe("812345678");
  });

  it("treats a re-delivery of the same event as already applied", async () => {
    const { core, store } = await app();
    const event = linked();
    await core.bus.publish(event);
    await core.bus.publish(event);

    expect(await store.identity.listIdentities()).toHaveLength(1);
    const handles = await core.outbox.all();
    // One identity.verified event only: the second delivery reached the inbox
    // and was answered `already handled`, not replayed into a new person.
    expect(handles.filter((row) => row.event.event_type === "core.identity.verified")).toHaveLength(1);
  });

  it("refuses a second code for a person who already carries one", async () => {
    const { core, store } = await app();
    await core.bus.publish(linked());
    await expect(
      core.identity.consumeIdentityLinked(linked({ wasla_code: "WSL-0Q2M-9XKD-N" })),
    ).rejects.toMatchObject({ code: "conflict" });

    expect(await store.identity.listIdentities()).toHaveLength(1);
  });

  it("refuses a code that already belongs to another identity instead of merging", async () => {
    const { core, store } = await app();
    await core.bus.publish(linked());
    await expect(
      core.identity.consumeIdentityLinked(
        linked({ legacy_id: "move-user-9999", external_id: "812345999", wasla_code: CODE }),
      ),
    ).rejects.toMatchObject({ code: "conflict" });

    expect(await store.identity.listIdentities()).toHaveLength(1);
  });

  it("refuses a malformed code and creates no person", async () => {
    const { core, store } = await app();
    await expect(core.identity.consumeIdentityLinked(linked({ wasla_code: "WSL-7Q2M-9XKD-4" }))).rejects.toMatchObject({
      code: "invalid_request",
    });
    expect(await store.identity.listIdentities()).toHaveLength(0);
  });

  it("links a person who has no code yet without inventing one", async () => {
    const { core, store } = await app();
    await core.bus.publish(linked({ wasla_code: null }));

    const identities = await store.identity.listIdentities();
    expect(identities).toHaveLength(1);
    expect(await store.identity.getPublicHandle(identities[0]!.identity_id)).toBeUndefined();
  });

  it("refuses an undeclared field rather than using the parts that look familiar", async () => {
    const { core, store } = await app();
    const event = linked();
    await expect(
      core.identity.consumeIdentityLinked({ ...event, payload: { ...event.payload, rating: 5 } }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    expect(await store.identity.listIdentities()).toHaveLength(0);
  });
});
