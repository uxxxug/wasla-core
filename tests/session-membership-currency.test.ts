/**
 * B-42 (owner decision 2026-12-19): every authorization decision is taken
 * against the CURRENT session and the CURRENT membership in the authoritative
 * store, never against claims a caller is holding.
 *
 * Measured on `main` at `b86b53e`, before any edit:
 *
 *  - A membership could not be revoked, its roles could not be changed and it
 *    could not expire: `membership` had no lifecycle at all, so "revocation
 *    takes effect for an existing session" was not a question CORE could even
 *    be asked.
 *  - `IdentityService.authorize` was synchronous and decided from the
 *    `AuthenticatedPrincipal` object it was handed: `actor.permissions`,
 *    `actor.roles` and a WeakMap of per-organization roles captured once by
 *    `authenticate`. Anything that held that object after the session was
 *    revoked, or after the identity was suspended, was still allowed; and an
 *    object copied with `{ ...actor, roles: ["platform_admin"], permissions }`
 *    was authorized as a platform administrator for every unscoped permission,
 *    because nothing checked that CORE had produced it.
 *  - The object was mutable: `actor.permissions.push("events.replay")` changed
 *    what the next `authorize` call answered.
 *
 * What this file pins:
 *
 *  1. Tampering: a claims object CORE did not mint, or one altered after it
 *     was minted, is refused (401), and the minted object cannot be mutated.
 *     A bearer token altered by one character is refused (401); the token is
 *     opaque and only its hash is stored, so there are no claims inside it.
 *  2. Staleness: revoking or expiring the session, suspending the identity,
 *     revoking a membership, changing its roles or letting it expire is
 *     honoured by the very next decision made with claims minted before the
 *     change — no re-login, no cache to wait out.
 *  3. Versioning: a membership carries a `version` that every change bumps,
 *     changes are conditional on the version the caller read (a lost update is
 *     a 409, not a silent overwrite), and claims minted under an older version
 *     are refused as stale rather than half-honoured.
 *  4. Concurrency: decisions racing a revocation are each either "allowed,
 *     read before the revocation committed" or "refused"; once the revocation
 *     has returned, no decision is allowed, and nothing fails with anything
 *     but a refusal.
 *
 * Runs on the reference store always, and on PostgreSQL when `DATABASE_URL`
 * is set, where the reads and the conditional update are real statements on
 * separate connections.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createCoreApp, type CoreApp } from "../src/app.js";
import { FixedClock } from "../src/platform/clock.js";
import { CoreError } from "../src/platform/errors.js";
import {
  memoryPersistence,
  postgresPersistence,
  type Persistence,
} from "../src/platform/persistence/backends.js";
import type { Permission, Role } from "../src/modules/identity-access/domain.js";
import type { AuthenticatedPrincipal } from "../src/modules/identity-access/service.js";

const url = process.env.DATABASE_URL;
const START = new Date("2026-12-19T08:00:00.000Z");
const CORR = "b42-currency";
const HOUR = 60 * 60 * 1000;
const TABLES = `identity_public_handle, session, membership, principal, identity_link, identity,
  organization, outbox, inbox, audit_entry`;
const RACERS = 24;

interface Backend {
  readonly name: string;
  readonly enabled: boolean;
  make(): Promise<{ core: CoreApp; clock: FixedClock; store: Persistence }>;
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
      return { core: createCoreApp({ clock, persistence: store, rateLimit: false }), clock, store };
    },
    async close() {},
  },
  {
    name: "postgres",
    enabled: Boolean(url),
    async make() {
      if (!pool) {
        const { Pool } = await import("pg");
        pool = new Pool({ connectionString: url, max: RACERS + 4 });
      }
      await pool.query(`truncate ${TABLES} restart identity cascade`);
      const clock = new FixedClock(START);
      const store = postgresPersistence(pool as never, clock);
      return { core: createCoreApp({ clock, persistence: store, rateLimit: false }), clock, store };
    },
    async close() {
      await pool?.end();
      pool = undefined;
    },
  },
];

/** The refusal code of a rejected decision, or "allowed". */
async function decision(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return "allowed";
  } catch (error) {
    if (error instanceof CoreError) return error.code;
    throw error;
  }
}

for (const backend of backends) {
  describe.skipIf(!backend.enabled)(`B-42: current session and membership on ${backend.name}`, () => {
    let core: CoreApp;
    let clock: FixedClock;
    let store: Persistence;
    let organizationId: string;

    beforeEach(async () => {
      ({ core, clock, store } = await backend.make());
      organizationId = (
        await core.organization.create({ name: "B-42 Org", country_code: "SA", correlation_id: CORR })
      ).organization_id;
    });

    afterAll(async () => {
      await backend.close();
    });

    async function member(
      reference: string,
      roles: Role[],
      options: { expires_at?: string | null } = {},
    ) {
      const registered = await core.identity.registerIdentity({
        channel_type: "phone",
        external_id: reference,
        correlation_id: CORR,
      });
      const membership = await core.identity.grantMembership({
        principal_id: registered.principal.principal_id,
        organization_id: organizationId,
        roles,
        correlation_id: CORR,
        ...(options.expires_at !== undefined ? { expires_at: options.expires_at } : {}),
      });
      const { session, token } = await core.identity.issueSession({
        principal_id: registered.principal.principal_id,
        channel_type: "phone",
        correlation_id: CORR,
      });
      const actor = await core.identity.authenticate(token);
      return { registered, membership, session, token, actor };
    }

    async function accessCheck(token: string, permission: Permission) {
      const response = await core.router.handle({
        method: "POST",
        url: "/v1/access/check",
        headers: { authorization: `Bearer ${token}` },
        body: { permission, organization_id: organizationId },
      });
      return response;
    }

    describe("tampering", () => {
      it("refuses a claims object CORE did not mint (401), even a faithful copy", async () => {
        const { actor } = await member("tamper-copy", ["org_member"]);
        const copy: AuthenticatedPrincipal = { ...actor };
        expect(await decision(() => core.identity.authorize(copy, "organization.read", organizationId))).toBe(
          "unauthenticated",
        );
      });

      it("refuses escalated claims (401) and does not let them reach an unscoped permission", async () => {
        const { actor } = await member("tamper-escalate", ["org_member"]);
        const forged: AuthenticatedPrincipal = {
          ...actor,
          roles: ["platform_admin"],
          permissions: ["events.replay", "session.issue", "identity.write"],
        };
        expect(await decision(() => core.identity.authorize(forged, "events.replay"))).toBe("unauthenticated");
        expect(await decision(() => core.identity.hasToolPermission(forged, "tools.execute"))).toBe(
          "unauthenticated",
        );
        expect(
          await decision(() => core.identity.authorizeMembershipGrant(forged, organizationId, ["platform_admin"])),
        ).toBe("unauthenticated");
      });

      it("mints immutable claims: mutating them throws and changes no decision", async () => {
        const { actor } = await member("tamper-mutate", ["org_member"]);
        expect(Object.isFrozen(actor)).toBe(true);
        expect(Object.isFrozen(actor.permissions)).toBe(true);
        expect(Object.isFrozen(actor.roles)).toBe(true);
        expect(() => (actor.permissions as Permission[]).push("events.replay")).toThrow(TypeError);
        expect(() => {
          (actor as unknown as { roles: Role[] }).roles = ["platform_admin"];
        }).toThrow(TypeError);
        expect(await decision(() => core.identity.authorize(actor, "events.replay"))).toBe("forbidden");
      });

      it("refuses a bearer token altered by one character (401); the token carries no claims", async () => {
        const { token } = await member("tamper-token", ["org_admin"]);
        const last = token.at(-1) === "A" ? "B" : "A";
        const altered = `${token.slice(0, -1)}${last}`;
        expect((await accessCheck(altered, "organization.read")).status).toBe(401);
        expect((await accessCheck(token, "organization.read")).status).toBe(200);
      });
    });

    describe("staleness: the next decision honours the change", () => {
      it("session revoked after authentication: the held claims are refused (401)", async () => {
        const { actor, session } = await member("stale-session", ["org_admin"]);
        expect(await decision(() => core.identity.authorize(actor, "organization.read", organizationId))).toBe(
          "allowed",
        );
        await core.identity.revokeSession(session.session_id, CORR);
        expect(await decision(() => core.identity.authorize(actor, "organization.read", organizationId))).toBe(
          "unauthenticated",
        );
      });

      it("session expired after authentication: the held claims are refused (401)", async () => {
        const { actor } = await member("stale-expiry", ["org_admin"]);
        clock.advance(13 * HOUR);
        expect(await decision(() => core.identity.authorize(actor, "organization.read", organizationId))).toBe(
          "unauthenticated",
        );
      });

      it("identity suspended after authentication: the held claims are refused", async () => {
        const { actor, registered } = await member("stale-suspend", ["org_admin"]);
        // Suspension has no service operation; the authoritative store is
        // changed directly, which is what an operator would do.
        const identity = await store.identity.getIdentity(registered.identity.identity_id);
        await store.boundary.run(async (scope) => {
          await store.identity.updateIdentity({ ...identity!, status: "suspended" }, scope);
        });
        expect(await decision(() => core.identity.authorize(actor, "organization.read", organizationId))).toBe(
          "forbidden",
        );
      });

      it("membership revoked after authentication: refused at once, for HTTP and in process", async () => {
        const { actor, token, membership } = await member("stale-revoke", ["org_admin"]);
        expect((await accessCheck(token, "organization.write")).body).toMatchObject({ allowed: true });
        const revoked = await core.identity.revokeMembership({
          membership_id: membership.membership_id,
          correlation_id: CORR,
        });
        expect(revoked.revoked_at).not.toBeNull();
        expect(revoked.version).toBe(membership.version + 1);
        expect(await decision(() => core.identity.authorize(actor, "organization.read", organizationId))).not.toBe(
          "allowed",
        );
        expect((await accessCheck(token, "organization.write")).body).toMatchObject({ allowed: false });
        const current = await core.router.handle({
          method: "GET",
          url: "/v1/sessions/current",
          headers: { authorization: `Bearer ${token}` },
        });
        expect(current.status).toBe(200);
        expect(current.body).toMatchObject({ organization_ids: [], roles: [], permissions: [] });
      });

      it("revoking twice is a no-op that keeps the first revocation instant and version", async () => {
        const { membership } = await member("revoke-twice", ["org_member"]);
        const first = await core.identity.revokeMembership({ membership_id: membership.membership_id, correlation_id: CORR });
        clock.advance(1000);
        const second = await core.identity.revokeMembership({ membership_id: membership.membership_id, correlation_id: CORR });
        expect(second.revoked_at).toBe(first.revoked_at);
        expect(second.version).toBe(first.version);
      });

      it("role downgraded after authentication: held claims are stale (401); fresh ones carry the new roles", async () => {
        const { actor, token, membership } = await member("stale-downgrade", ["org_admin"]);
        const changed = await core.identity.changeMembershipRoles({
          membership_id: membership.membership_id,
          roles: ["org_member"],
          expected_version: membership.version,
          correlation_id: CORR,
        });
        expect(changed.version).toBe(membership.version + 1);
        expect(changed.roles).toEqual(["org_member"]);
        expect(await decision(() => core.identity.authorize(actor, "organization.read", organizationId))).toBe(
          "unauthenticated",
        );
        expect((await accessCheck(token, "organization.write")).body).toMatchObject({ allowed: false });
        expect((await accessCheck(token, "organization.read")).body).toMatchObject({ allowed: true });
        const fresh = await core.identity.authenticate(token);
        expect(fresh.roles).toEqual(["org_member"]);
      });

      it("a role change conditional on an old version is refused (409) and changes nothing", async () => {
        const { membership } = await member("lost-update", ["org_admin"]);
        await core.identity.changeMembershipRoles({
          membership_id: membership.membership_id,
          roles: ["org_member"],
          expected_version: membership.version,
          correlation_id: CORR,
        });
        expect(
          await decision(() =>
            core.identity.changeMembershipRoles({
              membership_id: membership.membership_id,
              roles: ["org_admin"],
              expected_version: membership.version,
              correlation_id: CORR,
            }),
          ),
        ).toBe("conflict");
        const [stored] = await core.identity.membershipsOf(membership.principal_id);
        expect(stored?.roles).toEqual(["org_member"]);
        expect(stored?.version).toBe(membership.version + 1);
      });

      it("membership expiry is honoured by the next decision and by the next authentication", async () => {
        const { actor, token } = await member("stale-membership-expiry", ["org_admin"], {
          expires_at: new Date(START.getTime() + HOUR).toISOString(),
        });
        expect(await decision(() => core.identity.authorize(actor, "organization.read", organizationId))).toBe(
          "allowed",
        );
        clock.advance(2 * HOUR);
        expect(await decision(() => core.identity.authorize(actor, "organization.read", organizationId))).not.toBe(
          "allowed",
        );
        const fresh = await core.identity.authenticate(token);
        expect(fresh.organization_ids).toEqual([]);
        expect(fresh.roles).toEqual([]);
      });

      it("refuses an expiry that is not after the grant (400)", async () => {
        const registered = await core.identity.registerIdentity({
          channel_type: "phone",
          external_id: "expiry-past",
          correlation_id: CORR,
        });
        expect(
          await decision(() =>
            core.identity.grantMembership({
              principal_id: registered.principal.principal_id,
              organization_id: organizationId,
              roles: ["org_member"],
              correlation_id: CORR,
              expires_at: START.toISOString(),
            }),
          ),
        ).toBe("invalid_request");
      });

      it("re-granting a revoked membership reactivates it under a new version; old claims stay refused", async () => {
        const { actor, membership, registered } = await member("regrant", ["org_admin"]);
        await core.identity.revokeMembership({ membership_id: membership.membership_id, correlation_id: CORR });
        const regranted = await core.identity.grantMembership({
          principal_id: registered.principal.principal_id,
          organization_id: organizationId,
          roles: ["org_member"],
          correlation_id: CORR,
        });
        expect(regranted.membership_id).toBe(membership.membership_id);
        expect(regranted.revoked_at).toBeNull();
        expect(regranted.version).toBe(membership.version + 2);
        expect(await decision(() => core.identity.authorize(actor, "organization.write", organizationId))).not.toBe(
          "allowed",
        );
      });

      it("a service issuer whose service membership was revoked can no longer issue sessions", async () => {
        const adapter = await member("issuer-revoked", ["service"]);
        const target = await core.identity.registerIdentity({
          channel_type: "phone",
          external_id: "issuer-target",
          correlation_id: CORR,
        });
        await core.identity.revokeMembership({ membership_id: adapter.membership.membership_id, correlation_id: CORR });
        const response = await core.router.handle({
          method: "POST",
          url: "/v1/sessions",
          headers: { authorization: `Bearer ${adapter.token}` },
          body: { principal_id: target.principal.principal_id, channel_type: "phone" },
        });
        expect(response.status).toBe(403);
      });

      it("the B-42a ceiling reads current memberships: a revoked platform_admin membership no longer blocks", async () => {
        const adapter = await member("ceiling-adapter", ["service"]);
        const formerAdmin = await member("ceiling-former-admin", ["platform_admin"]);
        const issue = () =>
          core.router.handle({
            method: "POST",
            url: "/v1/sessions",
            headers: { authorization: `Bearer ${adapter.token}` },
            body: { principal_id: formerAdmin.registered.principal.principal_id, channel_type: "phone" },
          });
        expect((await issue()).status).toBe(403);
        await core.identity.revokeMembership({
          membership_id: formerAdmin.membership.membership_id,
          correlation_id: CORR,
        });
        expect((await issue()).status).toBe(201);
      });

      it("every membership change is audited with its version", async () => {
        const { membership } = await member("audited", ["org_admin"]);
        await core.identity.changeMembershipRoles({
          membership_id: membership.membership_id,
          roles: ["org_member"],
          expected_version: membership.version,
          correlation_id: CORR,
        });
        await core.identity.revokeMembership({ membership_id: membership.membership_id, correlation_id: CORR });
        const actions = (await core.audit.entries())
          .filter((entry) => entry.entity_id === membership.membership_id)
          .map((entry) => [entry.action, (entry.metadata as { version?: number }).version] as const)
          // One clock instant for all three; the version is the order.
          .sort((a, b) => (a[1] ?? 0) - (b[1] ?? 0));
        expect(actions).toEqual([
          ["membership.granted", 1],
          ["membership.roles_changed", 2],
          ["membership.revoked", 3],
        ]);
      });
    });

    describe("concurrency", () => {
      it("decisions racing a revocation: each is allowed or refused; none is allowed after it returns", async () => {
        const { actor, membership } = await member("race-revoke", ["org_admin"]);
        const racing = Array.from({ length: RACERS }, () =>
          decision(() => core.identity.authorize(actor, "organization.write", organizationId)),
        );
        const revocation = core.identity.revokeMembership({
          membership_id: membership.membership_id,
          correlation_id: CORR,
        });
        const outcomes = await Promise.all(racing);
        await revocation;
        for (const outcome of outcomes) expect(["allowed", "forbidden", "unauthenticated"]).toContain(outcome);
        const after = await Promise.all(
          Array.from({ length: RACERS }, () =>
            decision(() => core.identity.authorize(actor, "organization.write", organizationId)),
          ),
        );
        expect(after.filter((outcome) => outcome === "allowed")).toEqual([]);
      });

      it("concurrent role changes from one version: exactly one wins, the rest are 409", async () => {
        const { membership } = await member("race-change", ["org_admin"]);
        const outcomes = await Promise.all(
          Array.from({ length: 6 }, (_, i) =>
            decision(() =>
              core.identity.changeMembershipRoles({
                membership_id: membership.membership_id,
                roles: i % 2 === 0 ? ["org_member"] : ["support_agent"],
                expected_version: membership.version,
                correlation_id: CORR,
              }),
            ),
          ),
        );
        expect(outcomes.filter((o) => o === "allowed")).toHaveLength(1);
        expect(outcomes.filter((o) => o === "conflict")).toHaveLength(5);
        const [stored] = await core.identity.membershipsOf(membership.principal_id);
        expect(stored?.version).toBe(membership.version + 1);
      });

      it("revocation racing a role change: the membership ends revoked or the change is refused, never both lost", async () => {
        const { membership } = await member("race-revoke-change", ["org_admin"]);
        const [change, revoke] = await Promise.all([
          decision(() =>
            core.identity.changeMembershipRoles({
              membership_id: membership.membership_id,
              roles: ["org_member"],
              expected_version: membership.version,
              correlation_id: CORR,
            }),
          ),
          decision(() =>
            core.identity.revokeMembership({ membership_id: membership.membership_id, correlation_id: CORR }),
          ),
        ]);
        expect(revoke).toBe("allowed");
        expect(["allowed", "conflict"]).toContain(change);
        const [stored] = await core.identity.membershipsOf(membership.principal_id);
        expect(stored?.revoked_at).not.toBeNull();
      });
    });
  });
}
