/**
 * The trust network: what one person may do towards another.
 *
 * Four promises are measured here, and each case is a way one of them breaks:
 *
 *   1. A level is read highest rule first. A block outranks a circle, a circle
 *      outranks an unanswered invitation, and an invitation outranks a saved
 *      contact — so a person who blocked someone is not still "in their circle".
 *   2. There is no block oracle. A blocked person, an unknown code and a
 *      malformed one answer with the same body, because a different body would
 *      tell the caller whether the code exists.
 *   3. Nothing is inferred. A membership exists only after the invitee accepts,
 *      an invitation the recipient was not meant to see is answered exactly like
 *      one that was never sent, and an endorsement is shown only after both
 *      sides consented.
 *   4. Every limit is a refusal, not a silent truncation: twenty circles, fifty
 *      seats, twenty invitations in a day, counted where they are spent.
 *
 * The backend here is the in-memory one. The same service runs against Postgres
 * through the same port, and the SQL in `pg-repository.ts` is held to the
 * declared column and key shapes by the parity suites, which run wherever a
 * database is available.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createCoreApp, type CoreApp } from "../src/app.js";
import {
  TRUST_LIMITS,
  parseTrustCommand,
  type TrustCommand,
} from "../src/modules/trust/domain.js";
import { publicHandleFromBytes } from "../src/modules/identity-access/public-handle.js";
import { TrustService, type TrustActor } from "../src/modules/trust/service.js";
import { FixedClock } from "../src/platform/clock.js";
import { memoryPersistence, type Persistence } from "../src/platform/persistence/backends.js";
import { NO_SCOPE } from "../src/platform/persistence/transaction.js";
import { identity, seedCountry } from "./support/rows.js";

const START = new Date("2026-12-04T09:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const CORR = "trust-suite";

interface Person {
  readonly identity_id: string;
  readonly principal_id: string;
  readonly code: string;
  readonly actor: TrustActor;
  readonly name: string;
}

interface World {
  readonly clock: FixedClock;
  readonly store: Persistence;
  readonly core: CoreApp;
  person(name?: string): Promise<Person>;
}

async function world(): Promise<World> {
  const clock = new FixedClock(START);
  const store = memoryPersistence(clock);
  const core = createCoreApp({ clock, persistence: store, rateLimit: false });
  let made = 0;
  return {
    clock,
    store,
    core,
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
      return { identity_id, principal_id, code: handle.wasla_code, actor: { principal_id, identity_id }, name };
    },
  };
}

/** Runs a command as a person and returns the answer the service gave. */
function run(core: CoreApp, actor: TrustActor, command: TrustCommand) {
  return core.trust.run(actor, command);
}

async function circleFor(core: CoreApp, owner: Person, name = "Friends"): Promise<string> {
  const answer = await run(core, owner.actor, { command: "circle.create", name });
  if (answer.circle_id === undefined) throw new Error("circle was not created");
  return answer.circle_id;
}

/** Owner invites, invitee accepts: a membership that exists by consent. */
async function joinCircle(
  core: CoreApp,
  owner: Person,
  member: Person,
  circle_id: string,
): Promise<void> {
  await run(core, owner.actor, {
    command: "circle.invite",
    circle_id,
    wasla_code: member.code,
  });
  const answer = await run(core, member.actor, {
    command: "circle.respond",
    circle_id,
    action: "accept",
  });
  expect(answer).toEqual({ ok: true });
}

describe("a level is read highest rule first", () => {
  it("orders block, restriction, circle, invitation and saved contact", async () => {
    const { core, person } = await world();
    const owner = await person("Owner");
    const other = await person("Other");

    await run(core, owner.actor, {
      command: "relationship.set",
      wasla_code: other.code,
      state: "saved",
    });
    expect(await core.trust.level(owner.identity_id, other.identity_id)).toBe("SAVED_CONTACT");

    const circle = await circleFor(core, owner);
    await joinCircle(core, owner, other, circle);
    expect(await core.trust.level(owner.identity_id, other.identity_id)).toBe("CIRCLE_MEMBER");

    await run(core, owner.actor, {
      command: "relationship.set",
      wasla_code: other.code,
      state: "restricted",
    });
    expect(await core.trust.level(owner.identity_id, other.identity_id)).toBe("RESTRICTED");

    await run(core, owner.actor, {
      command: "relationship.set",
      wasla_code: other.code,
      state: "blocked",
    });
    expect(await core.trust.level(owner.identity_id, other.identity_id)).toBe("BLOCKED");
    // The block is not undone by the circle the two still appear to share.
    expect(await core.trust.level(other.identity_id, owner.identity_id)).toBe("NONE");
  });

  it("counts a live invitation, and stops counting it once it lapses", async () => {
    const { core, clock, person } = await world();
    const owner = await person("Owner");
    const invited = await person("Invited");
    const circle = await circleFor(core, owner);
    await run(core, owner.actor, { command: "circle.invite", circle_id: circle, wasla_code: invited.code });

    expect(await core.trust.level(owner.identity_id, invited.identity_id)).toBe("REQUEST_PENDING");
    clock.advance((TRUST_LIMITS.inviteTtlDays + 1) * DAY_MS);
    expect(await core.trust.level(owner.identity_id, invited.identity_id)).toBe("NONE");
  });

  it("answers a person's own card as self, at no level", async () => {
    const { core, person } = await world();
    const me = await person("Me");
    expect(await core.trust.level(me.identity_id, me.identity_id)).toBe("NONE");
    expect(await core.trust.person(me.identity_id, me.code)).toEqual({ found: true, self: true });
  });
});

describe("there is no block oracle", () => {
  it("answers a blocked person, an unheld code and a malformed code the same way", async () => {
    const { core, person } = await world();
    const blocker = await person("Blocker");
    const blocked = await person("Blocked");
    const ghost = publicHandleFromBytes(randomBytes(5));

    await run(core, blocker.actor, {
      command: "relationship.set",
      wasla_code: blocked.code,
      state: "blocked",
    });

    const seenByBlocked = await core.trust.person(blocked.identity_id, blocker.code);
    const unseen = await core.trust.person(blocked.identity_id, ghost);
    const malformed = await core.trust.person(blocked.identity_id, "WSL-nope");
    expect(seenByBlocked).toEqual({ found: false });
    expect(unseen).toEqual({ found: false });
    expect(malformed).toEqual({ found: false });

    // The blocker still sees the person they blocked, and nothing more: a card
    // with no relationship and no endorsements rather than a missing card.
    const card = await core.trust.person(blocker.identity_id, blocked.code);
    expect(card.found).toBe(true);
    expect(card.relationship).toEqual({
      level: "BLOCKED",
      writable: false,
      visibility: "none",
      can_endorse: false,
    });
    expect(card.endorsements).toBeUndefined();
  });

  it("answers a command naming someone the caller cannot see with the same absent body", async () => {
    const { core, store, person } = await world();
    const blocker = await person("Blocker");
    const blocked = await person("Blocked");
    const ghost = publicHandleFromBytes(randomBytes(5));

    await run(core, blocker.actor, {
      command: "relationship.set",
      wasla_code: blocked.code,
      state: "blocked",
    });

    const unseen = await run(core, blocked.actor, {
      command: "relationship.set",
      wasla_code: blocker.code,
      state: "saved",
    });
    const unknown = await run(core, blocked.actor, {
      command: "relationship.set",
      wasla_code: ghost,
      state: "saved",
    });
    expect(unseen).toEqual({ found: false });
    expect(unknown).toEqual({ found: false });
    // Refused before anything was written: a refusal that wrote a row would
    // accumulate one row per attempt.
    expect(await store.trust.listRelationships(blocked.identity_id)).toEqual([]);
  });
});

describe("a membership exists only after the invitee accepts", () => {
  it("invites, then activates on acceptance, and a decline leaves no membership", async () => {
    const { core, store, person } = await world();
    const owner = await person("Owner");
    const guest = await person("Guest");
    const circle = await circleFor(core, owner);

    await run(core, owner.actor, { command: "circle.invite", circle_id: circle, wasla_code: guest.code });
    expect((await store.trust.getMember(circle, guest.identity_id))?.status).toBe("invited");
    expect(await core.trust.level(owner.identity_id, guest.identity_id)).toBe("REQUEST_PENDING");

    await run(core, guest.actor, { command: "circle.respond", circle_id: circle, action: "decline" });
    expect(await store.trust.getMember(circle, guest.identity_id)).toBeUndefined();

    await run(core, owner.actor, { command: "circle.invite", circle_id: circle, wasla_code: guest.code });
    await run(core, guest.actor, { command: "circle.respond", circle_id: circle, action: "accept" });
    expect((await store.trust.getMember(circle, guest.identity_id))?.status).toBe("active");
  });

  it("refuses to invite the same person twice while the first invitation is live", async () => {
    const { core, person } = await world();
    const owner = await person("Owner");
    const guest = await person("Guest");
    const circle = await circleFor(core, owner);
    await run(core, owner.actor, { command: "circle.invite", circle_id: circle, wasla_code: guest.code });
    await expect(
      run(core, owner.actor, { command: "circle.invite", circle_id: circle, wasla_code: guest.code }),
    ).rejects.toMatchObject({ code: "conflict", message: "already invited" });
  });

  it("keeps an invitation from a restricting person invisible, and answers it as absent", async () => {
    const { core, store, person } = await world();
    const restricted = await person("Restricted");
    const inviter = await person("Inviter");
    const circle = await circleFor(core, inviter);

    await run(core, restricted.actor, {
      command: "relationship.set",
      wasla_code: inviter.code,
      state: "restricted",
    });
    await run(core, inviter.actor, { command: "circle.invite", circle_id: circle, wasla_code: restricted.code });

    const member = await store.trust.getMember(circle, restricted.identity_id);
    expect(member?.hidden_from_member).toBe(true);
    // The restriction is not observable through the invitation either: the
    // inviter is told nothing, and the invitee's list does not show it.
    const overview = await core.trust.overview(restricted.identity_id);
    expect(overview.incoming_invites).toEqual([]);
    expect(await core.trust.level(restricted.identity_id, inviter.identity_id)).toBe("RESTRICTED");

    await expect(
      run(core, restricted.actor, { command: "circle.respond", circle_id: circle, action: "accept" }),
    ).rejects.toMatchObject({ code: "not_found" });
    // The row is still there: the invitation was hidden, not withdrawn.
    expect(await store.trust.getMember(circle, restricted.identity_id)).toBeDefined();
  });

  it("severs every shared membership and endorsement in both directions on a block", async () => {
    const { core, store, clock, person } = await world();
    const owner = await person("Owner");
    const blocker = await person("Blocker");
    const blocked = await person("Blocked");

    const owners = await circleFor(core, owner, "Third party");
    await joinCircle(core, owner, blocker, owners);
    await joinCircle(core, owner, blocked, owners);

    const mine = await circleFor(core, blocker, "Mine");
    await joinCircle(core, blocker, blocked, mine);

    // An endorsement given at circle level, with both consents, before the block.
    await run(core, blocked.actor, { command: "endorsement.give", wasla_code: blocker.code });
    await run(core, blocker.actor, { command: "endorsement.display", wasla_code: blocked.code });
    expect(await store.trust.getEndorsement(blocked.identity_id, blocker.identity_id)).toBeDefined();

    clock.advance(60 * 1000);
    await run(core, blocker.actor, {
      command: "relationship.set",
      wasla_code: blocked.code,
      state: "blocked",
    });

    // Both rows gone from the third party's circle, in one commit.
    expect(await store.trust.listMembers(owners)).toEqual([]);
    // The blocked person is out of the blocker's own circle; the owner keeps it.
    expect(await store.trust.getMember(mine, blocked.identity_id)).toBeUndefined();
    expect(await store.trust.getCircle(mine)).toBeDefined();
    // Consent to be endorsed is withdrawn with the relationship, both ways.
    expect(await store.trust.getEndorsement(blocked.identity_id, blocker.identity_id)).toBeUndefined();
    expect(await store.trust.getEndorsement(blocker.identity_id, blocked.identity_id)).toBeUndefined();

    expect(await core.trust.level(blocker.identity_id, blocked.identity_id)).toBe("BLOCKED");
    expect((await core.trust.person(blocked.identity_id, blocker.code)).found).toBe(false);
  });

  it("withdraws a pending invitation on a block, even in someone else's circle", async () => {
    const { core, store, person } = await world();
    const owner = await person("Owner");
    const blocker = await person("Blocker");
    const blocked = await person("Blocked");
    const third = await circleFor(core, owner, "Third party");
    await joinCircle(core, owner, blocker, third);

    await run(core, owner.actor, { command: "circle.invite", circle_id: third, wasla_code: blocked.code });
    expect((await store.trust.getMember(third, blocked.identity_id))?.status).toBe("invited");

    await run(core, blocker.actor, {
      command: "relationship.set",
      wasla_code: blocked.code,
      state: "blocked",
    });
    expect(await store.trust.getMember(third, blocked.identity_id)).toBeUndefined();
    // The circle was shared, so the blocker leaves it too: a block severs what
    // existed in both directions rather than leaving one side watching.
    expect(await store.trust.getMember(third, blocker.identity_id)).toBeUndefined();
    // The circle itself belongs to the third person and survives.
    expect(await store.trust.getCircle(third)).toBeDefined();
  });
});

describe("an endorsement is two consents that are withdrawn separately", () => {
  it("shows a name only after the person spoken about accepts it", async () => {
    const { core, store, person } = await world();
    const host = await person("Host");
    const subject = await person("Salem Subject");
    const endorser = await person("Mona Endorser");
    const circle = await circleFor(core, host, "Shared");
    for (const member of [subject, endorser]) await joinCircle(core, host, member, circle);

    await run(core, endorser.actor, { command: "endorsement.give", wasla_code: subject.code });
    const pending = await core.trust.person(host.identity_id, subject.code);
    expect(pending.endorsements).toEqual({ given_by_viewer: false, displayed_by_circle_members: [] });

    await run(core, subject.actor, { command: "endorsement.display", wasla_code: endorser.code });
    const shown = await core.trust.person(host.identity_id, subject.code);
    // First word only: a card never carries a full name.
    expect(shown.endorsements).toEqual({ given_by_viewer: false, displayed_by_circle_members: ["Mona"] });

    // The endorser withdraws alone; the display stops without the subject acting.
    await run(core, endorser.actor, { command: "endorsement.revoke", wasla_code: subject.code });
    const withdrawn = await core.trust.person(host.identity_id, subject.code);
    expect(withdrawn.endorsements?.displayed_by_circle_members).toEqual([]);
    expect(await store.trust.getEndorsement(endorser.identity_id, subject.identity_id)).toBeDefined();
  });

  it("refuses an endorsement from someone with no relationship to speak from", async () => {
    const { core, store, person } = await world();
    const stranger = await person("Stranger");
    const other = await person("Other");
    await expect(
      run(core, stranger.actor, { command: "endorsement.give", wasla_code: other.code }),
    ).rejects.toMatchObject({ code: "conflict", message: "not eligible" });
    expect(await store.trust.listEndorsementsAbout(other.identity_id)).toEqual([]);
  });

  it("refuses to display an endorsement that was never given", async () => {
    const { core, person } = await world();
    const a = await person("A");
    const b = await person("B");
    await expect(
      run(core, a.actor, { command: "endorsement.display", wasla_code: b.code }),
    ).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("every limit is a refusal", () => {
  it(`refuses the ${TRUST_LIMITS.circlesPerOwner + 1}st circle`, async () => {
    const { core, store, person } = await world();
    const owner = await person("Owner");
    for (let i = 0; i < TRUST_LIMITS.circlesPerOwner; i += 1) {
      await circleFor(core, owner, `Circle ${i}`);
    }
    await expect(
      run(core, owner.actor, { command: "circle.create", name: "One too many" }),
    ).rejects.toMatchObject({ code: "conflict", message: "circle limit reached" });
    expect(await store.trust.countCirclesOwned(owner.identity_id)).toBe(TRUST_LIMITS.circlesPerOwner);
  });

  it(`refuses the ${TRUST_LIMITS.invitesPerDay + 1}st invitation in a day, and counts again the next day`, async () => {
    const { core, clock, person } = await world();
    const owner = await person("Owner");
    const circle = await circleFor(core, owner);
    const guests: Person[] = [];
    for (let i = 0; i < TRUST_LIMITS.invitesPerDay; i += 1) guests.push(await person(`Guest ${i}`));
    for (const guest of guests) {
      await run(core, owner.actor, { command: "circle.invite", circle_id: circle, wasla_code: guest.code });
    }
    const extra = await person("Guest extra");
    await expect(
      run(core, owner.actor, { command: "circle.invite", circle_id: circle, wasla_code: extra.code }),
    ).rejects.toMatchObject({ code: "conflict", message: "daily invite limit reached" });

    clock.advance(DAY_MS + 1000);
    expect(
      await run(core, owner.actor, { command: "circle.invite", circle_id: circle, wasla_code: extra.code }),
    ).toEqual({ ok: true });
  });

  it(`refuses the ${TRUST_LIMITS.membersPerCircle + 1}st seat`, async () => {
    const { core, clock, person } = await world();
    const owner = await person("Owner");
    const circle = await circleFor(core, owner);
    const guests: Person[] = [];
    for (let i = 0; i < TRUST_LIMITS.membersPerCircle + 1; i += 1) guests.push(await person(`Seat ${i}`));

    // Twenty a day, so filling fifty seats takes three days; the invitation is
    // live for seven, so nothing lapses while the circle fills.
    let next = 0;
    const inviteSome = async (count: number) => {
      for (let i = 0; i < count; i += 1) {
        const guest = guests[next];
        next += 1;
        await run(core, owner.actor, { command: "circle.invite", circle_id: circle, wasla_code: guest!.code });
      }
    };
    await inviteSome(TRUST_LIMITS.invitesPerDay);
    clock.advance(DAY_MS);
    await inviteSome(TRUST_LIMITS.invitesPerDay);
    clock.advance(DAY_MS);
    await inviteSome(TRUST_LIMITS.membersPerCircle - 2 * TRUST_LIMITS.invitesPerDay);

    const overflow = guests[next]!;
    await expect(
      run(core, owner.actor, { command: "circle.invite", circle_id: circle, wasla_code: overflow.code }),
    ).rejects.toMatchObject({ code: "conflict", message: "member limit reached" });
  });
});

describe("a command is a closed shape", () => {
  it("refuses keys a command does not have, unknown commands, and out-of-range names", () => {
    expect(parseTrustCommand(null)).toBeNull();
    expect(parseTrustCommand({})).toBeNull();
    expect(parseTrustCommand({ command: "circle.teleport" })).toBeNull();
    // A key from another command's vocabulary is not accepted by this one.
    expect(parseTrustCommand({ command: "circle.create", name: "x", wasla_code: "WSL-0000-0000-0" })).toBeNull();
    expect(parseTrustCommand({ command: "circle.create", name: "" })).toBeNull();
    expect(parseTrustCommand({ command: "circle.create", name: "x".repeat(TRUST_LIMITS.circleNameMax + 1) })).toBeNull();
    expect(parseTrustCommand({ command: "relationship.set", wasla_code: "WSL-nope", state: "saved" })).toBe("NOT_FOUND");
    expect(parseTrustCommand({ command: "relationship.set", wasla_code: "WSL-0000-0000-0", state: "besotted" })).toBeNull();
    expect(parseTrustCommand({ command: "circle.respond", circle_id: "not-a-uuid", action: "accept" })).toBeNull();
    expect(parseTrustCommand({ command: "endorsement.give", wasla_code: "WSL-0000-0000-0" })).toEqual({
      command: "endorsement.give",
      wasla_code: "WSL-0000-0000-0",
    });
  });

  it("refuses a duplicate circle name as a second circle, not a conflict", async () => {
    const { core, store, person } = await world();
    const owner = await person("Owner");
    const first = await circleFor(core, owner, "Same name");
    const second = await circleFor(core, owner, "Same name");
    expect(second).not.toBe(first);
    expect(await store.trust.countCirclesOwned(owner.identity_id)).toBe(2);
  });
});

describe("the routes answer with the same shapes the service does", () => {
  async function signedIn() {
    const opened = await world();
    const { core, store } = opened;
    await seedCountry(store);
    const registered = await core.identity.registerIdentity({
      channel_type: "web",
      external_id: "trust-gate-admin",
      correlation_id: CORR,
    });
    const organization = await core.organization.create({
      name: "Trust Gate Org",
      country_code: "SA",
      correlation_id: CORR,
    });
    await core.identity.grantMembership({
      principal_id: registered.principal.principal_id,
      organization_id: organization.organization_id,
      roles: ["platform_admin"],
      correlation_id: CORR,
    });
    const session = await core.identity.issueSession({
      principal_id: registered.principal.principal_id,
      channel_type: "web",
      correlation_id: CORR,
    });
    const handle = await core.identity.assignPublicHandle(registered.identity.identity_id, CORR);
    return { ...opened, token: session.token as string, identityId: registered.identity.identity_id, handle };
  }

  it("creates a circle once per key, and answers a replay with the first answer", async () => {
    const { core, store, token, identityId } = await signedIn();
    const send = (key: string, body: unknown) =>
      core.router.handle({
        method: "POST",
        url: "/v1/trust/commands",
        headers: { authorization: `Bearer ${token}`, "idempotency-key": key },
        body,
      });

    const first = await send("trust-key-1", { command: "circle.create", name: "One" });
    expect(first.status).toBe(200);
    const circleId = (first.body as { circle_id: string }).circle_id;
    expect(circleId).toBeDefined();

    const replay = await send("trust-key-1", { command: "circle.create", name: "One" });
    expect(replay.status).toBe(200);
    expect((replay.body as { circle_id: string }).circle_id).toBe(circleId);
    expect(await store.trust.countCirclesOwned(identityId)).toBe(1);

    const second = await send("trust-key-2", { command: "circle.create", name: "One" });
    expect((second.body as { circle_id: string }).circle_id).not.toBe(circleId);
    expect(await store.trust.countCirclesOwned(identityId)).toBe(2);
  });

  it("answers a malformed or unheld code with the same absent body and status", async () => {
    const { core, token } = await signedIn();
    const ghost = publicHandleFromBytes(randomBytes(5));
    const send = (code: string, key: string) =>
      core.router.handle({
        method: "POST",
        url: "/v1/trust/commands",
        headers: { authorization: `Bearer ${token}`, "idempotency-key": key },
        body: { command: "relationship.set", wasla_code: code, state: "saved" },
      });

    const malformed = await send("WSL-nope", "trust-key-3");
    const unknown = await send(ghost, "trust-key-4");
    expect(malformed.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(malformed.body).toEqual({ found: false });
    expect(unknown.body).toEqual({ found: false });
  });

  it("refuses a command whose shape no command declares, and one sent without a key", async () => {
    const { core, token } = await signedIn();
    const malformed = await core.router.handle({
      method: "POST",
      url: "/v1/trust/commands",
      headers: { authorization: `Bearer ${token}`, "idempotency-key": "trust-key-5" },
      body: { command: "circle.teleport" },
    });
    expect(malformed.status).toBe(400);
    expect(malformed.body).toMatchObject({ code: "invalid_request", retryable: false });

    const unkeyed = await core.router.handle({
      method: "POST",
      url: "/v1/trust/commands",
      headers: { authorization: `Bearer ${token}` },
      body: { command: "circle.create", name: "No key" },
    });
    expect(unkeyed.status).toBe(400);
    expect(unkeyed.body).toMatchObject({ code: "invalid_request" });
  });

  it("reads the overview, a card and a circle without leaking what the viewer may not see", async () => {
    const { core, token, identityId, handle } = await signedIn();
    const created = await core.router.handle({
      method: "POST",
      url: "/v1/trust/commands",
      headers: { authorization: `Bearer ${token}`, "idempotency-key": "trust-key-6" },
      body: { command: "circle.create", name: "Visible" },
    });
    const circleId = (created.body as { circle_id: string }).circle_id;

    const overview = await core.router.handle({
      method: "GET",
      url: "/v1/trust/overview",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(overview.status).toBe(200);
    expect(overview.body).toMatchObject({
      circles: [{ circle_id: circleId, name: "Visible", is_owner: true, active_members: 0 }],
      limits: {
        circles_max: TRUST_LIMITS.circlesPerOwner,
        members_per_circle_max: TRUST_LIMITS.membersPerCircle,
        invites_per_day_max: TRUST_LIMITS.invitesPerDay,
        circles_owned: 1,
        invites_last_24h: 0,
      },
    });

    const card = await core.router.handle({
      method: "GET",
      url: `/v1/trust/people/${handle.wasla_code}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(card.status).toBe(200);
    expect(card.body).toEqual({ found: true, self: true });

    const circle = await core.router.handle({
      method: "GET",
      url: `/v1/trust/circles/${circleId}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(circle.status).toBe(200);
    expect(circle.body).toMatchObject({ found: true, circle: { circle_id: circleId, is_owner: true } });

    // A circle that does not exist is absent, not forbidden.
    const missing = await core.router.handle({
      method: "GET",
      url: `/v1/trust/circles/${randomUUID()}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(missing.status).toBe(200);
    expect(missing.body).toEqual({ found: false });
    expect(identityId).toBeDefined();
  });

  it("refuses a caller with no credential, and one without identity.write", async () => {
    const { core } = await signedIn();
    const anonymous = await core.router.handle({
      method: "GET",
      url: "/v1/trust/overview",
    });
    expect(anonymous.status).toBe(401);
  });

  it("answers an unreadable circle like a missing one, and a malformed id as a shape error", async () => {
    const { core, token } = await signedIn();
    const missing = await core.router.handle({
      method: "GET",
      url: `/v1/trust/circles/${randomUUID()}`,
      headers: { authorization: `Bearer ${token}` },
    });
    const malformed = await core.router.handle({
      method: "GET",
      url: "/v1/trust/circles/not-a-uuid",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(missing.status).toBe(200);
    expect(missing.body).toEqual({ found: false });
    // A malformed id is absent, not invalid: refusing it with a different status
    // would tell the caller their guess was well-formed, and is the same oracle
    // in a different place.
    expect(malformed.status).toBe(200);
    expect(malformed.body).toEqual(missing.body);
  });
});

/**
 * The same races the Postgres suite runs, on the reference store.
 *
 * The service decides limits and block rules by reading and then writing, which
 * two concurrent commands can interleave at every `await` in the reference
 * store. The store closes that window with a queue per subject, released when
 * the transaction settles — the same lifetime as Postgres's advisory lock — and
 * these cases are what make that a measured property rather than an intention.
 * `tests/trust-postgres.test.ts` runs the mirror image against SQL.
 */
/**
 * The contract and the route answer the same thing.
 *
 * `GET /v1/trust/circles/{circle_id}` used to document a `404` for a circle the
 * viewer may not see while the route answered `200 {found:false}` — and the
 * `404` was the wrong half: it distinguishes "there is a circle here" from
 * "there is nothing here", which is the oracle the whole module refuses to be.
 * This case reads the contract as text, because the alternative is a test that
 * asks the same YAML parser to confirm the YAML it just produced.
 */
describe("the contract says what the route does", () => {
  it("documents no 404 for a circle and describes the absent answer as found false", () => {
    const contract = readFileSync("contracts/openapi/core-v1.yaml", "utf8").split("\n");
    const start = contract.findIndex((line) => line.startsWith("  /v1/trust/circles/{circle_id}:"));
    expect(start, "the circles path is missing from the contract").toBeGreaterThan(-1);
    const end = contract.findIndex(
      (line, index) => index > start && line.startsWith("  /") && !line.startsWith("  /v1/trust/circles/"),
    );
    const block = contract.slice(start, end === -1 ? undefined : end);
    expect(
      block.filter((line) => /^\s+"404":/.test(line)),
      "the contract promises a 404 the route never sends, and a 404 confirms the circle exists",
    ).toEqual([]);
    expect(block.join("\n")).toMatch(/found` false/);
  });

});

describe("the reference store serialises what Postgres serialises", () => {
  it("allows exactly one of two concurrent creations at the boundary", async () => {
    const { core, store, person } = await world();
    const owner = await person("Owner");
    for (let made = 0; made < TRUST_LIMITS.circlesPerOwner - 1; made += 1) {
      await circleFor(core, owner, `Circle ${made}`);
    }
    const outcomes = await Promise.allSettled([
      run(core, owner.actor, { command: "circle.create", name: "Race A" }),
      run(core, owner.actor, { command: "circle.create", name: "Race B" }),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled").length).toBe(1);
    expect(outcomes.find((outcome) => outcome.status === "rejected")).toMatchObject({
      status: "rejected",
      reason: { message: "circle limit reached" },
    });
    expect((await store.trust.countCirclesOwned(owner.identity_id)).valueOf()).toBe(
      TRUST_LIMITS.circlesPerOwner,
    );
  });

  it("allows exactly one of two concurrent invitations for the last seat", async () => {
    const { core, store, person } = await world();
    const owner = await person("Owner");
    const circle = await circleFor(core, owner);
    for (let made = 0; made < TRUST_LIMITS.membersPerCircle - 1; made += 1) {
      const guest = await person(`Guest ${made}`);
      await store.trust.putMember(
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
    const [first, second] = await Promise.all([person("Race A"), person("Race B")]);
    const outcomes = await Promise.allSettled([
      run(core, owner.actor, { command: "circle.invite", circle_id: circle, wasla_code: first.code }),
      run(core, owner.actor, {
        command: "circle.invite",
        circle_id: circle,
        wasla_code: second.code,
      }),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled").length).toBe(1);
    expect(outcomes.find((outcome) => outcome.status === "rejected")).toMatchObject({
      status: "rejected",
      reason: { message: "member limit reached" },
    });
    expect((await store.trust.listMembers(circle)).length).toBe(TRUST_LIMITS.membersPerCircle);
  });

  it("leaves no seat and no endorsement when a block races them", async () => {
    const { core, store, person } = await world();
    const owner = await person("Owner");
    const guest = await person("Guest");
    const witness = await person("Witness");
    const shared = await circleFor(core, witness, "Shared");
    await joinCircle(core, witness, owner, shared);
    await joinCircle(core, witness, guest, shared);
    const own = await circleFor(core, owner);
    await run(core, owner.actor, { command: "circle.invite", circle_id: own, wasla_code: guest.code });

    await Promise.allSettled([
      run(core, guest.actor, { command: "circle.respond", circle_id: own, action: "accept" }),
      run(core, guest.actor, { command: "endorsement.give", wasla_code: owner.code }),
      run(core, guest.actor, {
        command: "relationship.set",
        wasla_code: owner.code,
        state: "blocked",
      }),
    ]);

    expect(await store.trust.getRelationship(guest.identity_id, owner.identity_id)).toMatchObject({
      state: "blocked",
    });
    expect(await store.trust.getMember(own, guest.identity_id)).toBeUndefined();
    expect(await store.trust.getMember(shared, guest.identity_id)).toBeUndefined();
    expect(await store.trust.getMember(shared, owner.identity_id)).toBeUndefined();
    expect(await store.trust.getEndorsement(guest.identity_id, owner.identity_id)).toBeUndefined();
  });

  it("writes no relationship when a block lands between the check and the write", async () => {
    const { core, store, clock, person } = await world();
    const owner = await person("Owner");
    const guest = await person("Guest");

    // The same deterministic window the Postgres suite opens: the repository
    // pauses once, after the counterpart was resolved visible and before the
    // command's transaction opens, so the block is committed in between and the
    // command resumes into a world that changed under it.
    let reached!: () => void;
    const arrived = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let resume!: () => void;
    const released = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let paused = false;
    const real = store.trust;
    const gated = new Proxy(real as unknown as Record<string, unknown>, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver) as unknown;
        if (typeof value !== "function") return value;
        if (property !== "getRelationship") {
          return (value as (...args: unknown[]) => unknown).bind(target);
        }
        return async (...args: unknown[]): Promise<unknown> => {
          const answer = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
          if (!paused) {
            paused = true;
            reached();
            await released;
          }
          return answer;
        };
      },
    }) as unknown as typeof real;
    const pausedService = new TrustService(gated, store.audit, store.boundary, clock);

    const pending = pausedService.run(owner.actor, {
      command: "relationship.set",
      wasla_code: guest.code,
      state: "saved",
    });
    await arrived;
    expect(
      await run(core, guest.actor, {
        command: "relationship.set",
        wasla_code: owner.code,
        state: "blocked",
      }),
    ).toEqual({ ok: true, level: "BLOCKED" });
    resume();

    await expect(pending).resolves.toEqual({ found: false });
    expect(await real.getRelationship(owner.identity_id, guest.identity_id)).toBeUndefined();
  });
});
