import { forbidden, unauthenticated } from "../../platform/errors.js";
import { AUTHENTICATED, anonymous } from "../../platform/http/authentication.js";
import { objectBody } from "../../platform/http/body.js";
import { natural, newEachTime } from "../../platform/http/retry.js";
import type { RequestContext, Router } from "../../platform/http/router.js";
import { CHANNEL_TYPES, TOOL_PERMISSIONS } from "./domain.js";
import type { ChannelType, Permission, Role, ToolPermission } from "./domain.js";
import type { AuthenticatedPrincipal, CurrentAuthority, IdentityService } from "./service.js";

const CHANNELS: readonly ChannelType[] = CHANNEL_TYPES;
const ROLES: readonly Role[] = [
  "platform_admin",
  "org_admin",
  "org_member",
  "support_agent",
  "service",
];

/**
 * The authenticated caller the router already established.
 *
 * There is no second authentication here, and no second read of
 * `authorization`. Until milestone 30 every handler that needed a caller
 * authenticated one itself, which made authentication a property of a function
 * body: 28 registrations answered `400` about the body to a caller with no
 * credential at all, and the two fulfillment reads answered `404` for an
 * unknown identifier and `401` for a real one. The router now authenticates
 * before it parses anything, so by the time a handler runs the question is
 * already answered — and answering it twice would let the two answers differ.
 */
export function currentPrincipal(
  ctx: RequestContext<AuthenticatedPrincipal>,
): AuthenticatedPrincipal {
  // Unreachable on a route that declared `AUTHENTICATED`: the router refuses
  // the request before the handler exists. Reachable only if a route declares
  // itself anonymous and then asks who the caller is, which is a contradiction
  // in the registration, and is refused rather than guessed.
  if (ctx.principal === null) throw unauthenticated("missing bearer token");
  return ctx.principal;
}

export async function requirePrincipal(
  ctx: RequestContext<AuthenticatedPrincipal>,
  identity: IdentityService,
  permission: Permission,
  organizationId?: string,
): Promise<AuthenticatedPrincipal> {
  return (await requireAuthority(ctx, identity, permission, organizationId)).actor;
}

/**
 * `requirePrincipal`, answering also the authority the decision was taken
 * from: the session and memberships as the store holds them now (B-42). A
 * handler that needs a role for a second check asks this, never the claims.
 */
export async function requireAuthority(
  ctx: RequestContext<AuthenticatedPrincipal>,
  identity: IdentityService,
  permission: Permission,
  organizationId?: string,
): Promise<{ actor: AuthenticatedPrincipal; authority: CurrentAuthority }> {
  const actor = currentPrincipal(ctx);
  const authority = await identity.authorize(actor, permission, organizationId);
  return { actor, authority };
}

/**
 * A platform operator surface: the permission is necessary, and so is the
 * `platform_admin` role (audit finding F-AUTHZ-4, 2026-12-16).
 *
 * `requirePrincipal` without an organization checks only that the permission
 * appears in the union of the caller's roles. `organization.write` is held by
 * every `org_admin` and `organization.read` by every `org_member` of every
 * tenant, so a route that is not about one organization — event
 * subscriptions, the delivery queue, the national geography reference data,
 * the notification log — was open to any tenant's administrator (and, for the
 * reads, to any tenant's member). Measured on `main` @ aa670d7: an `org_admin`
 * of tenant A registered `https://attacker.example/hook` for
 * `core.payment.captured` (201) and renamed country `SA` with currency `USD`
 * (201); an `org_member` of A listed tenant B's notifications (200).
 */
export async function requirePlatformOperator(
  ctx: RequestContext<AuthenticatedPrincipal>,
  identity: IdentityService,
  permission: Permission,
): Promise<AuthenticatedPrincipal> {
  const { actor, authority } = await requireAuthority(ctx, identity, permission);
  if (!authority.roles.includes("platform_admin")) {
    throw forbidden("platform operator surface: requires platform_admin", { permission });
  }
  return actor;
}

export function registerIdentityRoutes(
  router: Router<AuthenticatedPrincipal>,
  identity: IdentityService,
): void {
  // Resolve-or-create an identity from a channel account. Idempotent by design.
  router.post(
    "/v1/identities",
    objectBody(
      { name: "channel_type", kind: "enum", values: CHANNELS, required: true },
      { name: "external_id", kind: "text", required: true },
      { name: "display_name", kind: "nullable_text" },
      { name: "source_system", kind: "text" },
      { name: "legacy_id", kind: "nullable_text" },
    ),
    // An unknown caller has to be able to appear: this is where a person who
    // has never spoken to CORE becomes a principal, so requiring a credential
    // here would mean no credential could ever be obtained.
    anonymous("the entry point: a caller with no identity yet asks for one"),
    natural(
      "registerIdentity resolves an existing identity by its (channel_type, external_id) link: measured on main at bd92b69 the second call answered 200 rather than 201 with the same identity_id and principal_id, and no identity, principal or identity_link row was added",
    ),
    async (ctx) => {
    const sourceSystem = ctx.input.text("source_system");
    const result = await identity.registerIdentity({
      channel_type: ctx.input.requiredText("channel_type") as ChannelType,
      external_id: ctx.input.requiredText("external_id"),
      display_name: ctx.input.text("display_name") ?? null,
      correlation_id: ctx.correlation_id,
      ...(typeof sourceSystem === "string" ? { source_system: sourceSystem } : {}),
      legacy_id: ctx.input.text("legacy_id") ?? null,
    });
    return {
      status: result.created ? 201 : 200,
      body: {
        identity_id: result.identity.identity_id,
        principal_id: result.principal.principal_id,
        status: result.identity.status,
        created: result.created,
      },
    };
  });

  // Issue a session for an existing principal.
  router.post(
    "/v1/sessions",
    objectBody(
      { name: "principal_id", kind: "text", required: true },
      { name: "channel_type", kind: "enum", values: CHANNELS, required: true },
    ),
    // **Not** the login surface, and this is the correction milestone 31 makes.
    // Measured on `main` at `b63585d`: with no credential at all, and given the
    // `principal_id` of a tenant's administrator — a value returned by
    // `GET /v1/sessions/current`, by every membership answer and by audit reads,
    // so not a secret — this route answered `201` with a working token, and that
    // token read `GET /v1/sessions/current` as `platform_admin` with 14
    // permissions. Issuing a session is not "asking to log in": it is deciding
    // that a named principal's credential may now exist, and CORE has no way to
    // check a person's channel account from here.
    //
    // So the decision moves to whoever can already prove *something*: a caller
    // holding `session.issue` — `platform_admin`, or a `service` credential held
    // by the channel adapter that did authenticate the person on its own channel.
    // The first credential of an environment cannot come from this route by
    // construction, and comes from `npm run bootstrap:credential`, which needs
    // database access rather than an HTTP request.
    AUTHENTICATED,
    newEachTime(
      "issuing a session is the one write where a repeat must create something: a caller asking twice wants two credentials, and collapsing them would hand back a token the first call may already have discarded — revocation, not idempotency, is how a session is undone",
    ),
    async (ctx) => {
    // Not scoped to an organization: a session is not org-scoped — it carries
    // every membership the principal has — so there is no organization to check
    // it against, and pretending otherwise would be a check that reads as a
    // boundary and is not one. That `session.issue` is unscoped, so any service
    // credential can mint a session for any principal rather than only for the
    // people its own channel speaks for, is recorded as B-42 and is not
    // half-answered here.
    const { actor: issuer, authority } = await requireAuthority(ctx, identity, "session.issue");
    const { session, token } = await identity.issueSession({
      principal_id: ctx.input.requiredText("principal_id"),
      channel_type: ctx.input.requiredText("channel_type") as ChannelType,
      correlation_id: ctx.correlation_id,
      issued_by: { actor_type: "principal", actor_id: issuer.principal_id, roles: authority.roles },
    });
    return {
      status: 201,
      body: {
        session_id: session.session_id,
        access_token: token,
        expires_at: session.expires_at,
        token_type: "Bearer",
      },
    };
  });

  // Verify the caller's own session. Returns principal, org membership and permissions.
  /**
   * Read one identity by id. A product stores only the id (a store's owner, a
   * ticket's assignee) and must be able to confirm it still exists and is
   * active when it links or re-links a resource. Without this, the only way to
   * verify an id was to guess by trying to register it.
   */
  router.get("/v1/identities/:identity_id", [], AUTHENTICATED, async (ctx) => {
    await requirePrincipal(ctx, identity, "identity.read");
    return { status: 200, body: await identity.requireIdentity(ctx.params["identity_id"]!) };
  });

  router.get("/v1/sessions/current", [], AUTHENTICATED, async (ctx) => {
    return { status: 200, body: currentPrincipal(ctx) };
  });

  router.post(
    "/v1/sessions/revoke",
    objectBody({ name: "session_id", kind: "text", required: true }),
    // B-40, answered. Measured on `main` at `b63585d`: with no credential, this
    // route ended a `platform_admin`'s live session — `204`, and the
    // administrator's next request answered `401 session expired or revoked`.
    // With a well-formed id that did not exist it answered `204` **and then
    // terminated the process**, because the call below was made without `await`:
    // the rejection escaped the router's error handling as an unhandled
    // rejection, so the caller was told a revocation succeeded that never
    // happened, and an unauthenticated request was a remote kill.
    AUTHENTICATED,
    natural(
      "revocation is a state machine that is a no-op once it has happened: the second call finds the session already revoked and answers the same way, because a session cannot be revoked twice",
    ),
    async (ctx) => {
    // Awaited, and the entitlement rule lives in the service next to the lookup
    // it depends on: whose session this is cannot be decided without reading it,
    // and deciding it here would mean a second read whose answer could differ.
    await identity.revokeSessionAs(
      currentPrincipal(ctx),
      ctx.input.requiredText("session_id"),
      ctx.correlation_id,
    );
    return { status: 204, body: null };
  });

  // Service-to-service authorization probe used by MOVE and MARKET.
  router.post(
    "/v1/access/check",
    objectBody(
      { name: "permission", kind: "text", required: true },
      { name: "organization_id", kind: "text" },
    ),
    AUTHENTICATED,
    natural(
      "an entitlement check writes nothing at all — it is a read expressed as a POST because the question travels in the body — so a repeat is the same question asked twice",
    ),
    async (ctx) => {
    const actor = currentPrincipal(ctx);
    const permission = ctx.input.requiredText("permission") as Permission;
    const organizationId = ctx.input.text("organization_id") ?? undefined;
    try {
      await identity.authorize(actor, permission, organizationId);
      return { status: 200, body: { allowed: true, principal_id: actor.principal_id } };
    } catch {
      return { status: 200, body: { allowed: false, principal_id: actor.principal_id } };
    }
  });

  // The Tool Plane's authorization probe (uxxxug/wasla-tools). Its own
  // operation rather than two more values on `/v1/access/check`, because the v1
  // `Permission` enum is closed (R-3) — see `ToolPermission` in domain.ts. A
  // closed enum here too: an unknown tool permission is a `400`, not a silent
  // `allowed: false`, so a misconfigured caller learns it is asking nonsense.
  router.post(
    "/v1/tools/access/check",
    objectBody(
      { name: "permission", kind: "enum", values: TOOL_PERMISSIONS, required: true },
      { name: "organization_id", kind: "text" },
    ),
    AUTHENTICATED,
    natural(
      "a tool entitlement check writes nothing at all — it is a read expressed as a POST because the question travels in the body — so a repeat is the same question asked twice",
    ),
    async (ctx) => {
      const actor = currentPrincipal(ctx);
      const permission = ctx.input.requiredText("permission") as ToolPermission;
      const organizationId = ctx.input.text("organization_id") ?? undefined;
      const allowed = await identity.hasToolPermission(actor, permission, organizationId);
      return { status: 200, body: { allowed, principal_id: actor.principal_id, permission } };
    },
  );

  router.post(
    "/v1/memberships",
    objectBody(
      { name: "principal_id", kind: "text", required: true },
      { name: "organization_id", kind: "text", required: true },
      { name: "roles", kind: "enum_list", values: ROLES, required: true, minItems: 1 },
    ),
    AUTHENTICATED,
    natural(
      "a membership is unique on (organization_id, principal_id): measured on main at bd92b69 a repeat answered 409 and added no membership row, so the repeat is refused rather than duplicated",
    ),
    async (ctx) => {
    const roles = [...ctx.input.strings("roles")] as Role[];
    // Authenticated and authorized **on the organization being granted into**,
    // which this route required neither of until milestone 29 measured it. With
    // nothing at all — no token, no session, no membership — three ordinary calls
    // were a full escalation: `POST /v1/identities` makes a principal (anonymous
    // by design, since an unknown caller has to be able to appear), this route
    // granted that principal `org_admin` in **any organization id the caller
    // could name**, and `POST /v1/sessions` minted a bearer token for it. The
    // resulting token read another tenant's organization and answered 200.
    //
    // `organization.write` scoped to the target organization is the permission
    // that already means "may change who this organization is": `platform_admin`
    // holds it everywhere and `org_admin` holds it inside its own tenant, so an
    // administrator can add a colleague and nobody can add themselves. The first
    // membership of a brand-new organization is therefore a `platform_admin`
    // action, which is the same shape `POST /v1/organizations` already has.
    // And a role ceiling (audit finding F-AUTHZ-1): `platform_admin` and
    // `service` reach every tenant, so only a `platform_admin` may grant them.
    const actor = currentPrincipal(ctx);
    await identity.authorizeMembershipGrant(actor, ctx.input.requiredText("organization_id"), roles);
    const membership = await identity.grantMembership({
      principal_id: ctx.input.requiredText("principal_id"),
      organization_id: ctx.input.requiredText("organization_id"),
      roles,
      correlation_id: ctx.correlation_id,
      granted_by: actor.principal_id,
    });
    return { status: 201, body: membership };
  });
}
