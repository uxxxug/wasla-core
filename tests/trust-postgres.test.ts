/**
 * The trust network against Postgres, including the races.
 *
 * `tests/trust.test.ts` measures the service's promises on the reference store.
 * This file measures the same promises where the answers are decided by SQL: the
 * reads the service makes are on the transaction's own connection, the limits are
 * counted under an advisory lock, and a block and an invitation that arrive in
 * the same millisecond must still leave the graph consistent.
 *
 * Three things are asserted here that no structural gate can assert:
 *
 *   1. **Every command works through the SQL adapter.** A column name, a cast, an
 *      `order by` on a type that has no collation — the class of defect that only
 *      appears when the statement runs. The seat orderings in particular used to
 *      ask for the `"C"` collation on a `uuid`, which Postgres refuses outright.
 *   2. **A check and the write it authorises are one step.** Limits are counted
 *      after the lock is taken, so two concurrent creations at the boundary
 *      produce one circle and one refusal rather than two circles.
 *   3. **A block wins over everything that could arrive beside it.** A block
 *      raced against an invitation, an acceptance and an endorsement leaves the
 *      same state as a block that arrived first: no relationship the block
 *      forbids is left standing.
 *
 * The file is skipped entirely without `DATABASE_URL`, like every other
 * database-backed suite, and each worker gets its own database from
 * `tests/support/worker-database.ts`.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createCoreApp, type CoreApp } from "../src/app.js";
import { TRUST_LIMITS, type TrustCommand } from "../src/modules/trust/domain.js";
import { publicHandleFromBytes } from "../src/modules/identity-access/public-handle.js";
import { TrustService, type TrustActor } from "../src/modules/trust/service.js";
import { FixedClock } from "../src/platform/clock.js";
import { postgresPersistence, type Persistence } from "../src/platform/persistence/backends.js";
import { NO_SCOPE } from "../src/platform/persistence/transaction.js";
import { identity } from "./support/rows.js";

const url = process.env.DATABASE_URL;

const START = new Date("2026-12-04T09:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const CORR = "trust-postgres";

/**
 * The tables this file writes, children first.
 *
 * `cascade` reaches the rest of the schema from `identity`, which is what makes
 * the list short enough to state: everything that names an identity is a child
 * of it, and truncating the parents removes the children the same way an erase
 * would.
 */
const TABLES = `trust_endorsement, trust_consent_log, trust_circle_member, trust_circle,
  trust_relationship, session, principal, identity_link, identity_public_handle, identity,
  membership, audit_entry`;

interface Person {
  readonly identity_id: string;
  readonly principal_id: string;
  readonly code: string;
  readonly actor: TrustActor;
}

interface World {
  readonly core: CoreApp;
  readonly store: Persistence;
  readonly clock: FixedClock;
  person(name?: string): Promise<Person>;
}

describe.skipIf(!url)("the trust network on Postgres", () => {
  let pool: import("pg").Pool;
  let world: World;

  beforeAll(async () => {
    const { Pool } = await import("pg");
    // More connections than the service needs at rest, because the race tests
    // hold two transactions open at once and a pool of one would serialise them
    // in the client rather than in the database.
    pool = new Pool({ connectionString: url, max: 8 });
    const clock = new FixedClock(START);
    const store = postgresPersistence(pool as never, clock);
    const core = createCoreApp({ clock, persistence: store, rateLimit: false });
    let made = 0;
    world = {
      core,
      store,
      clock,
      async person(name = `Person ${(made += 1)}`): Promise<Person> {
        const identity_id = randomUUID();
        const principal_id = randomUUID();
        await store.identity.insertIdentity(
          { ...identity(identity_id), display_name: name },
          NO_SCOPE,
        );
        await store.identity.insertPrincipal(
          { principal_id, identity_id, created_at: START.toISOString(), service_name: null },
          NO_SCOPE,
        );
        const handle = await core.identity.assignPublicHandle(identity_id, CORR);
        return {
          identity_id,
          principal_id,
          code: handle.wasla_code,
          actor: { principal_id, identity_id },
        };
      },
    };
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await pool.query(`truncate ${TABLES} restart identity cascade`);
  });

  function run(actor: TrustActor, command: TrustCommand) {
    return world.core.trust.run(actor, command);
  }

  async function circleFor(owner: Person, name = "Friends"): Promise<string> {
    const answer = await run(owner.actor, { command: "circle.create", name });
    if (answer.circle_id === undefined) throw new Error("circle was not created");
    return answer.circle_id;
  }

  async function joinCircle(owner: Person, member: Person, circle_id: string): Promise<void> {
    await run(owner.actor, { command: "circle.invite", circle_id, wasla_code: member.code });
    expect(
      await run(member.actor, { command: "circle.respond", circle_id, action: "accept" }),
    ).toEqual({ ok: true });
  }

  it("runs every command through the SQL adapter", async () => {
    const owner = await world.person("Owner");
    const other = await world.person("Other");
    const circle = await circleFor(owner);

    await run(owner.actor, {
      command: "relationship.set",
      wasla_code: other.code,
      state: "saved",
    });
    expect(await world.core.trust.level(owner.identity_id, other.identity_id)).toBe(
      "SAVED_CONTACT",
    );

    await joinCircle(owner, other, circle);
    expect(await world.core.trust.level(owner.identity_id, other.identity_id)).toBe(
      "CIRCLE_MEMBER",
    );
    expect(
      await run(other.actor, {
        command: "circle.notification_policy",
        circle_id: circle,
        policy: "important",
      }),
    ).toEqual({ ok: true });

    const card = await world.core.trust.person(owner.identity_id, other.code);
    expect(card.found).toBe(true);
    expect(card.relationship?.level).toBe("CIRCLE_MEMBER");

    // The guest endorses the owner; the owner accepts; a third person who
    // shares the circle with the guest is the only one who may read the name.
    // Endorsement needs a real relationship to speak from, and a circle's owner
    // holds no seat in their own circle: the ladder answers `NONE` from a member
    // towards the owner. So the two are put in a circle a third person owns,
    // where both are active members — the only reachable endorsable level.
    const witness = await world.person("Witness");
    const shared = await circleFor(witness, "Shared");
    await joinCircle(witness, owner, shared);
    await joinCircle(witness, other, shared);
    expect(
      await run(other.actor, {
        command: "endorsement.give",
        wasla_code: owner.code,
      }),
    ).toEqual({ ok: true });
    expect(
      await run(owner.actor, {
        command: "endorsement.display",
        wasla_code: other.code,
      }),
    ).toEqual({ ok: true });
    const endorsed = await world.core.trust.person(other.identity_id, owner.code);
    expect(endorsed.endorsements?.given_by_viewer).toBe(true);
    const seenByWitness = await world.core.trust.person(witness.identity_id, owner.code);
    expect(seenByWitness.endorsements?.displayed_by_circle_members).toContain("Other");

    expect(
      await run(owner.actor, {
        command: "circle.remove_member",
        circle_id: circle,
        wasla_code: other.code,
      }),
    ).toEqual({ ok: true });
    expect(
      await run(owner.actor, { command: "circle.delete", circle_id: circle }),
    ).toEqual({ ok: true });
  });

  it("severs both sides' seats and both endorsements when one person blocks another", async () => {
    const owner = await world.person("Owner");
    const guest = await world.person("Guest");
    const third = await world.person("Third");
    const a = await circleFor(owner, "A");
    const b = await circleFor(third, "B");
    await joinCircle(owner, guest, a);
    await joinCircle(third, guest, b);
    await joinCircle(third, owner, b);
    await run(guest.actor, { command: "endorsement.give", wasla_code: owner.code });

    await run(guest.actor, {
      command: "relationship.set",
      wasla_code: owner.code,
      state: "blocked",
    });

    // Both parties left the third party's circle, the owner's circle lost the
    // guest, the pending invitation is gone, and the endorsement is gone.
    const members = await world.store.trust.listMembers(b);
    expect(members.map((row) => row.member_identity_id)).not.toContain(owner.identity_id);
    expect(members.map((row) => row.member_identity_id)).not.toContain(guest.identity_id);
    expect(await world.store.trust.getMember(a, guest.identity_id)).toBeUndefined();
    expect(await world.store.trust.getEndorsement(guest.identity_id, owner.identity_id)).toBeUndefined();
    // The owner's own circle row survives: a block is not a resignation.
    expect(await world.store.trust.getCircle(a)).toBeDefined();
  });

  it("hides a blocked, suspended, merged, service and unknown identity the same way", async () => {
    const viewer = await world.person("Viewer");
    const blocker = await world.person("Blocker");
    await run(blocker.actor, {
      command: "relationship.set",
      wasla_code: viewer.code,
      state: "blocked",
    });
    expect((await world.core.trust.person(viewer.identity_id, blocker.code)).found).toBe(false);

    const suspended = await world.person("Suspended");
    await pool.query(`update identity set status = 'suspended' where identity_id = $1`, [
      suspended.identity_id,
    ]);
    expect((await world.core.trust.person(viewer.identity_id, suspended.code)).found).toBe(false);

    // A merged identity is only legal when it names its survivor, which is why
    // the row is made here rather than by the helper: the point is that the
    // handle stops resolving once the person is merged, not that they are gone.
    const survivor = await world.person("Survivor");
    const merged = await world.person("Merged");
    await pool.query(
      `update identity set status = 'merged', canonical_identity_id = $2 where identity_id = $1`,
      [merged.identity_id, survivor.identity_id],
    );
    expect((await world.core.trust.person(viewer.identity_id, merged.code)).found).toBe(false);

    // A service principal is a system acting on CORE, not a person a card can
    // name: the directory answers nothing, so the code looks unheld.
    const serviceId = randomUUID();
    const servicePrincipal = randomUUID();
    await world.store.identity.insertIdentity(identity(serviceId), NO_SCOPE);
    await world.store.identity.insertPrincipal(
      {
        principal_id: servicePrincipal,
        identity_id: serviceId,
        created_at: START.toISOString(),
        service_name: "move",
      },
      NO_SCOPE,
    );
    const serviceHandle = await world.core.identity.assignPublicHandle(serviceId, CORR);
    expect((await world.core.trust.person(viewer.identity_id, serviceHandle.wasla_code)).found).toBe(
      false,
    );

    const ghost = publicHandleFromBytes(randomBytes(5));
    expect((await world.core.trust.person(viewer.identity_id, ghost)).found).toBe(false);
    expect((await world.core.trust.person(viewer.identity_id, "WSL-nope")).found).toBe(false);
  });

  it("appends the consent log and never rewrites it", async () => {
    const owner = await world.person("Owner");
    const other = await world.person("Other");
    const circle = await circleFor(owner);
    await joinCircle(owner, other, circle);
    await run(owner.actor, {
      command: "relationship.set",
      wasla_code: other.code,
      state: "saved",
    });

    const trail = await world.store.trust.listConsent(owner.identity_id);
    expect(trail.map((entry) => entry.action).sort()).toEqual([
      "circle.create",
      "circle.invite",
    ]);
    // The acceptance is the invitee's own decision, so it is the invitee's line.
    expect(
      (await world.store.trust.listConsent(other.identity_id)).map((entry) => entry.action),
    ).toEqual(["circle.respond.accept"]);
    // Append-only here means the module offers no statement that rewrites a
    // line: the log is a record of what was consented to, and the only
    // operations it has are an insert and two reads. What this asserts is the
    // consequence — a later command adds lines and changes none — because a
    // test cannot prove the absence of an update by making one.
    const snapshot = JSON.stringify(trail);
    await run(owner.actor, {
      command: "relationship.set",
      wasla_code: other.code,
      state: "blocked",
    });
    const after = await world.store.trust.listConsent(owner.identity_id);
    expect(after.length).toBe(trail.length);
    expect(JSON.stringify(after)).toBe(snapshot);
    // And a block that removes seats leaves the record that they were
    // consented to, which is the difference between a log and a mirror of the
    // current state.
    expect(
      (await world.store.trust.listConsent(other.identity_id)).map((entry) => entry.action),
    ).toEqual(["circle.respond.accept"]);
  });

  describe("limits are counted under the lock", () => {
    it("allows exactly one of two concurrent creations at the boundary", async () => {
      const owner = await world.person("Owner");
      for (let made = 0; made < TRUST_LIMITS.circlesPerOwner - 1; made += 1) {
        await circleFor(owner, `Circle ${made}`);
      }
      const outcomes = await Promise.allSettled([
        run(owner.actor, { command: "circle.create", name: "Race A" }),
        run(owner.actor, { command: "circle.create", name: "Race B" }),
      ]);
      expect(outcomes.filter((outcome) => outcome.status === "fulfilled").length).toBe(1);
      const refusal = outcomes.find((outcome) => outcome.status === "rejected");
      expect(refusal).toMatchObject({
        status: "rejected",
        reason: { message: "circle limit reached" },
      });
      expect(
        (await world.store.trust.listCirclesFor(owner.identity_id)).filter(
          (circle) => circle.owner_identity_id === owner.identity_id,
        ).length,
      ).toBe(TRUST_LIMITS.circlesPerOwner);
    });

    it("allows exactly one of two concurrent invitations for the last seat", async () => {
      const owner = await world.person("Owner");
      const circle = await circleFor(owner);
      // Seats are filled through the repository rather than by invitation: the
      // daily invitation limit would refuse the twentieth, and this case is
      // about the seat limit, not that one.
      for (let made = 0; made < TRUST_LIMITS.membersPerCircle - 1; made += 1) {
        const guest = await world.person(`Guest ${made}`);
        await world.store.trust.putMember(
          {
            circle_id: circle,
            member_identity_id: guest.identity_id,
            status: "active",
            invited_by_identity_id: owner.identity_id,
            note: null,
            hidden_from_member: false,
            invited_at: START.toISOString(),
            expires_at: null,
            joined_at: START.toISOString(),
            notification_policy: "all",
          },
          NO_SCOPE,
        );
      }
      const [first, second] = await Promise.all([world.person("Race A"), world.person("Race B")]);
      const outcomes = await Promise.allSettled(
        [first, second].map((guest) =>
          run(owner.actor, { command: "circle.invite", circle_id: circle, wasla_code: guest.code }),
        ),
      );
      expect(outcomes.filter((outcome) => outcome.status === "fulfilled").length).toBe(1);
      expect(outcomes.find((outcome) => outcome.status === "rejected")).toMatchObject({
        status: "rejected",
        reason: { message: "member limit reached" },
      });
      expect(
        (await world.store.trust.listMembers(circle)).length,
      ).toBe(TRUST_LIMITS.membersPerCircle);
    });

    it("allows exactly one of two concurrent invitations at the daily limit", async () => {
      const owner = await world.person("Owner");
      const circle = await circleFor(owner);
      for (let made = 0; made < TRUST_LIMITS.invitesPerDay - 1; made += 1) {
        const guest = await world.person(`Guest ${made}`);
        await run(owner.actor, {
          command: "circle.invite",
          circle_id: circle,
          wasla_code: guest.code,
        });
      }
      const [first, second] = await Promise.all([world.person("Race A"), world.person("Race B")]);
      const outcomes = await Promise.allSettled(
        [first, second].map((guest) =>
          run(owner.actor, { command: "circle.invite", circle_id: circle, wasla_code: guest.code }),
        ),
      );
      expect(outcomes.filter((outcome) => outcome.status === "fulfilled").length).toBe(1);
      expect(outcomes.find((outcome) => outcome.status === "rejected")).toMatchObject({
        status: "rejected",
        reason: { message: "daily invite limit reached" },
      });
      const trail = await world.store.trust.listConsent(owner.identity_id);
      expect(trail.filter((entry) => entry.action === "circle.invite").length).toBe(
        TRUST_LIMITS.invitesPerDay,
      );
    });
  });

  describe("a block never loses a race to what it forbids", () => {
    it("refuses an invitation that races a block, or severs it if it lands first", async () => {
      const owner = await world.person("Owner");
      const guest = await world.person("Guest");
      const circle = await circleFor(owner);
      const outcomes = await Promise.allSettled([
        run(owner.actor, { command: "circle.invite", circle_id: circle, wasla_code: guest.code }),
        run(guest.actor, {
          command: "relationship.set",
          wasla_code: owner.code,
          state: "blocked",
        }),
      ]);
      // One of the two orders happened; the invariant holds in both.
      const seated = await world.store.trust.getMember(circle, guest.identity_id);
      const blocked = await world.store.trust.getRelationship(guest.identity_id, owner.identity_id);
      expect(blocked?.state).toBe("blocked");
      expect(seated).toBeUndefined();
      if (outcomes[0].status === "rejected") {
        // A block that landed first hides the person, so the invitee's code
        // answers like an unheld one rather than confirming the block.
        expect(outcomes[0]).toMatchObject({
          status: "rejected",
          reason: { message: "not found" },
        });
      }
    });

    it("leaves no active membership when an acceptance races a block", async () => {
      const owner = await world.person("Owner");
      const guest = await world.person("Guest");
      const circle = await circleFor(owner);
      await run(owner.actor, { command: "circle.invite", circle_id: circle, wasla_code: guest.code });
      const outcomes = await Promise.allSettled([
        run(guest.actor, { command: "circle.respond", circle_id: circle, action: "accept" }),
        run(guest.actor, {
          command: "relationship.set",
          wasla_code: owner.code,
          state: "blocked",
        }),
      ]);
      expect(
        (await world.store.trust.getRelationship(guest.identity_id, owner.identity_id))?.state,
      ).toBe("blocked");
      const seated = await world.store.trust.getMember(circle, guest.identity_id);
      expect(seated).toBeUndefined();
      if (outcomes[0].status === "rejected") {
        expect(outcomes[0]).toMatchObject({ status: "rejected", reason: { code: "not_found" } });
      }
    });

    it("leaves no endorsement when one races a block", async () => {
      const owner = await world.person("Owner");
      const guest = await world.person("Guest");
      const circle = await circleFor(owner);
      await joinCircle(owner, guest, circle);
      const outcomes = await Promise.allSettled([
        run(owner.actor, { command: "endorsement.give", wasla_code: guest.code }),
        run(guest.actor, {
          command: "relationship.set",
          wasla_code: owner.code,
          state: "blocked",
        }),
      ]);
      expect(
        (await world.store.trust.getRelationship(guest.identity_id, owner.identity_id))?.state,
      ).toBe("blocked");
      expect(await world.store.trust.getEndorsement(owner.identity_id, guest.identity_id)).toBeUndefined();
      if (outcomes[0].status === "rejected") {
        expect(outcomes[0]).toMatchObject({
          status: "rejected",
          reason: { message: "not eligible" },
        });
      }
    });

    it("writes no relationship when a block lands between the check and the write", async () => {
      const owner = await world.person("Owner");
      const guest = await world.person("Guest");

      // A deterministic version of the window the review named, not a race
      // decided by timing: the repository pauses exactly once, on the read that
      // resolves the counterpart as visible and before the command's transaction
      // opens. The block is then committed through the ordinary service, and the
      // paused command resumes into a world that changed under it.
      let reached!: () => void;
      const arrived = new Promise<void>((resolve) => {
        reached = resolve;
      });
      let resume!: () => void;
      const released = new Promise<void>((resolve) => {
        resume = resolve;
      });
      let paused = false;
      const real = world.store.trust;
      const gated = new Proxy(real as unknown as Record<string, unknown>, {
        get(target, property, receiver) {
          const value = Reflect.get(target, property, receiver) as unknown;
          if (typeof value !== "function") return value;
          if (property !== "getRelationship") {
            return (value as (...args: unknown[]) => unknown).bind(target);
          }
          return async (...args: unknown[]): Promise<unknown> => {
            const answer = await (value as (...a: unknown[]) => Promise<unknown>).apply(
              target,
              args,
            );
            if (!paused) {
              paused = true;
              reached();
              await released;
            }
            return answer;
          };
        },
      }) as unknown as typeof real;
      const pausedService = new TrustService(gated, world.store.audit, world.store.boundary, world.clock);

      const pending = pausedService.run(owner.actor, {
        command: "relationship.set",
        wasla_code: guest.code,
        state: "saved",
      });
      await arrived;
      expect(
        await run(guest.actor, {
          command: "relationship.set",
          wasla_code: owner.code,
          state: "blocked",
        }),
      ).toEqual({ ok: true, level: "BLOCKED" });
      resume();

      // The hidden answer, identical to a code nobody holds, and no row: a
      // `saved` written after the block would be a relationship to a person the
      // viewer can no longer see.
      await expect(pending).resolves.toEqual({ found: false });
      expect(await real.getRelationship(owner.identity_id, guest.identity_id)).toBeUndefined();
      expect((await real.getRelationship(guest.identity_id, owner.identity_id))?.state).toBe(
        "blocked",
      );
    });
  });

  it("rolls back a refused command without leaving a row or a consent entry", async () => {
    const owner = await world.person("Owner");
    const other = await world.person("Other");
    const circle = await circleFor(owner);
    await run(owner.actor, { command: "circle.invite", circle_id: circle, wasla_code: other.code });
    await run(other.actor, { command: "circle.respond", circle_id: circle, action: "accept" });
    const before = (await world.store.trust.listConsent(other.identity_id)).length;
    await expect(
      run(other.actor, { command: "circle.respond", circle_id: circle, action: "accept" }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect((await world.store.trust.listConsent(other.identity_id)).length).toBe(before);
    expect(await world.store.trust.getMember(circle, other.identity_id)).toMatchObject({
      status: "active",
    });
  });

  it("expires an invitation by time, not by a sweep", async () => {
    const owner = await world.person("Owner");
    const guest = await world.person("Guest");
    const circle = await circleFor(owner);
    await run(owner.actor, { command: "circle.invite", circle_id: circle, wasla_code: guest.code });
    expect(await world.core.trust.level(owner.identity_id, guest.identity_id)).toBe(
      "REQUEST_PENDING",
    );
    world.clock.advance((TRUST_LIMITS.inviteTtlDays + 1) * DAY_MS);
    expect(await world.core.trust.level(owner.identity_id, guest.identity_id)).toBe("NONE");
    // The row is still there — expiry is a fact about time, not a deletion — and
    // the invitee can no longer answer it.
    await expect(
      run(guest.actor, { command: "circle.respond", circle_id: circle, action: "accept" }),
    ).rejects.toMatchObject({ code: "not_found" });
  });
});
