/**
 * Identity & Access domain (ADR 0003 — CORE is the source of truth for identity).
 *
 * Deliberate separations:
 *  - Identity      : the person/system that exists once in WASLA.
 *  - IdentityLink  : how that identity reaches us on a channel (Telegram, phone, email).
 *                    A channel account is NEVER the identity itself.
 *  - Principal     : the acting subject in a security decision.
 *  - Session       : an authenticated, expiring binding of a principal to a client.
 *  - Membership    : principal ↔ organization, carrying roles.
 */

export type IdentityStatus = "active" | "suspended" | "merged";

export interface Identity {
  identity_id: string;
  status: IdentityStatus;
  /** Set only when this identity was explicitly merged into another. Never automatic. */
  canonical_identity_id: string | null;
  display_name: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * What the retired legacy-identity columns hold for every identity CORE writes
 * (owner decision §6.2, migration 0037). `identity.source_system` and
 * `identity.legacy_id` were the bridge to a legacy identity (MOVE's key); WASLA
 * starts with a new independent identity, so nothing reads them and a new row
 * names CORE and no legacy key. Rows written before the decision keep what they
 * hold, as history; no code path changes or reads it.
 */
export const RETIRED_IDENTITY_COLUMNS = { source_system: "wasla-core", legacy_id: null } as const;

/**
 * The channels an identity can be linked on, as a runtime list.
 *
 * A list rather than a bare union so other code can check membership and, more
 * importantly, so a test can compare it against the notification module's
 * `RECEIVABLE_CHANNELS`. Those two lists are deliberately different — `web` and
 * `partner_api` are ways in with no address to answer on — and a difference that
 * only exists in two hand-written unions drifts silently.
 */
export const CHANNEL_TYPES = ["telegram", "phone", "email", "web", "partner_api"] as const;

export type ChannelType = (typeof CHANNEL_TYPES)[number];

export interface IdentityLink {
  identity_link_id: string;
  identity_id: string;
  channel_type: ChannelType;
  /** Identifier as issued by the channel. Unique per (channel_type, external_id). */
  external_id: string;
  verified_at: string | null;
  created_at: string;
  /**
   * Set once when a product erased an account resting on this link while
   * something still held it (migration 0034, review on #153); a later erasure
   * re-checks it. `null`: no erasure has asked for this link.
   */
  erasure_requested_at: string | null;
}

/**
 * The products whose accounts CORE links (ADR 0027). Each is the source of
 * truth for its own accounts, sessions and permissions; the value is the
 * `service_name` of that product's CORE service credential, so a caller's
 * system comes from its credential and never from a request body.
 */
export const ACCOUNT_SYSTEMS = ["wasla-market", "wasla-move", "wasla-trust"] as const;
export type AccountSystem = (typeof ACCOUNT_SYSTEMS)[number];

/**
 * The channels a link may rest on: ones a product can actually verify (signed
 * Telegram initData, an OTP to a phone or an e-mail address). `web` and
 * `partner_api` identifiers prove nothing about a person and cannot link.
 */
export const ACCOUNT_LINK_BASES = ["telegram", "phone", "email"] as const;
export type AccountLinkBasis = (typeof ACCOUNT_LINK_BASES)[number];

/**
 * "Account `account_id` in product `system` is CORE identity `identity_id`."
 * Made only on a verified channel identifier, never on similar data.
 */
export interface AccountLink {
  account_link_id: string;
  identity_id: string;
  system: AccountSystem;
  account_id: string;
  basis_channel_type: AccountLinkBasis;
  basis_external_id: string;
  basis_verified_at: string;
  status: "active" | "unlinked";
  linked_at: string;
  unlinked_at: string | null;
}

export interface Principal {
  principal_id: string;
  identity_id: string;
  created_at: string;
  /**
   * Set only when this principal *is* an external system rather than a person.
   * It is the answer to "who is calling", and it comes from the credential, so
   * no request may claim it. `null` for every human principal.
   */
  service_name: string | null;
}

export interface Session {
  session_id: string;
  principal_id: string;
  token_hash: string;
  channel_type: ChannelType;
  issued_at: string;
  expires_at: string;
  revoked_at: string | null;
}

/** Roles are CORE-level. Product-specific capability lives in the product. */
export type Role = "platform_admin" | "org_admin" | "org_member" | "support_agent" | "service";

/**
 * A principal's place in an organization, and the only source of its roles.
 *
 * B-42 (owner decision 2026-12-19): this row is the authoritative membership
 * store. Every authorization decision re-reads it; nothing a caller holds — a
 * token, an `AuthenticatedPrincipal`, a cache — is trusted in its place.
 *
 *  - `version` starts at 1 and every change (roles, revocation, re-grant)
 *    raises it by exactly one, conditionally on the version the writer read
 *    (migration 0036). Claims minted under an older version are stale.
 *  - `revoked_at` ends the membership; the row stays, because who held what
 *    and when is history, and the audit trail refers to it.
 *  - `expires_at` (optional) ends it without a write; `null` never expires.
 */
export interface Membership {
  membership_id: string;
  principal_id: string;
  organization_id: string;
  roles: Role[];
  created_at: string;
  version: number;
  expires_at: string | null;
  revoked_at: string | null;
}

/** Whether a membership grants anything at `now`: not revoked and not expired. */
export function isMembershipActive(membership: Membership, now: Date): boolean {
  if (membership.revoked_at !== null) return false;
  return membership.expires_at === null || new Date(membership.expires_at).getTime() > now.getTime();
}

export type Permission =
  | "identity.read"
  | "identity.write"
  | "organization.read"
  | "organization.write"
  | "fulfillment.request"
  | "fulfillment.read"
  | "money.authorize"
  | "support.act"
  | "events.submit"
  // Replaying history is separate from submitting an event, and much stronger:
  // it can re-drive consumers over facts from months ago and, in `reapply` mode,
  // ask handlers to act on them again. `events.submit` is held by every service
  // caller, so reusing it would have handed MARKET and MOVE the ability to
  // replay CORE's history. It is granted to `platform_admin` alone.
  | "events.replay"
  // Reviving a dead `outbox` or `event_delivery` row (B-27). Its own permission
  // rather than a reuse of `events.replay`, because the two reach different
  // systems: a replay re-drives CORE's own consumers, while a revival causes a
  // signed POST to leave the building for a partner's webhook. Also
  // `platform_admin` only, so neither MARKET nor MOVE can decide on CORE's behalf
  // that a dead-lettered event should be sent after all.
  | "events.revive"
  // Plans and their prices are operator territory; reading a subscription is
  // not. Split into two so a tenant can see what it is paying for without
  // also being able to publish a plan or collect a charge. The names are
  // CORE's own capabilities, not product features — a plan's `feature_key` is
  // opaque data and never becomes a permission (ADR 0018).
  | "subscription.read"
  | "subscription.write"
  // Reading a subject's standing and the signals behind it (ADR 0015). One
  // permission, not two: there is no route that writes a signal, because
  // signals arrive as events from the systems that observed them, so a
  // `reputation.write` permission would guard nothing and would advertise a
  // capability CORE does not have.
  | "reputation.read"
  // Minting a session for a principal, which is not "acting on behalf of" that
  // principal — it **is** that principal: the token the route returns carries
  // every role and permission its memberships give it, and CORE cannot tell it
  // apart from one the principal obtained itself. So this is the strongest
  // permission in the list, and deliberately not implied by `identity.write`:
  // editing an identity's display name and being able to become it are not the
  // same power, and a role that needs the first must not silently get the
  // second. Held by `platform_admin` and by `service` — a channel adapter
  // exists to obtain sessions for the people it speaks to — and by nothing
  // else. Before milestone 31 the route that consumes this required no
  // credential at all (B-39).
  | "session.issue";

/**
 * Role → permission mapping is data, not branching logic scattered in handlers
 * (ADR 0018: no product-specific logic in CORE).
 */
export const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  platform_admin: [
    "identity.read",
    "identity.write",
    "organization.read",
    "organization.write",
    "fulfillment.request",
    "fulfillment.read",
    "money.authorize",
    "support.act",
    "events.submit",
    "events.replay",
    "events.revive",
    "subscription.read",
    "subscription.write",
    "reputation.read",
    "session.issue",
  ],
  org_admin: [
    "identity.read",
    "organization.read",
    "organization.write",
    "fulfillment.request",
    "fulfillment.read",
    "subscription.read",
    "reputation.read",
  ],
  // Deliberately not granted to `org_member`: a standing is about a person or a
  // company, and reading everyone's is an administrative act, not an ordinary
  // member's.
  org_member: ["organization.read", "fulfillment.read"],
  // A support agent has to be able to see why a subscription was refused —
  // that is the whole reason an entitlement decision carries a reason rather
  // than a bare boolean.
  support_agent: [
    "identity.read",
    "organization.read",
    "fulfillment.read",
    "support.act",
    "subscription.read",
    // A support agent handling a complaint has to be able to see what a
    // standing is made of; that is the whole reason the signals are listable
    // rather than only summarised.
    "reputation.read",
  ],
  // A service caller exists to feed CORE events; submitting them is the point.
  // It also holds `session.issue`, because a channel adapter is how a person who
  // only ever speaks to Telegram or to MARKET gets a CORE credential at all: the
  // adapter authenticates the person the way its channel already does, then asks
  // CORE for a session on their behalf. That power is not scoped to the people a
  // given adapter actually speaks for — see B-42 — and the scoping is a separate
  // question from whether the route requires a credential, which is this one.
  service: [
    "fulfillment.request",
    "fulfillment.read",
    "identity.read",
    "events.submit",
    "session.issue",
  ],
};

/**
 * Tool Plane permissions (waslah-app/tools), kept **outside** `Permission`.
 *
 * The published v1 `Permission` enum is closed: `scripts/lib/contract-compat.mjs`
 * classifies an added enum value as breaking (R-3), because a consumer that
 * validates `GET /v1/sessions/current` strictly would reject a principal
 * carrying a value it has never seen. So these never appear in a principal's
 * `permissions` and are answered by their own operation,
 * `POST /v1/tools/access/check`, which is additive.
 *
 * - `tools.execute`: start a run on the Tool Plane, which executes externally
 *   sourced tools in isolated runners. The plane asks before every run, so a
 *   revoked role stops the next run.
 * - `tools.approve`: approve a run of a `high`/`critical` risk tool, which the
 *   plane refuses without a human approval. Separate from `tools.execute` so
 *   the initiator and the approver are distinguishable; the plane also refuses
 *   an approval by the run's own initiator.
 *
 * Held by `platform_admin` alone. Granting either to `service` (a product
 * running tools for its users) or to `org_admin` is an owner decision; until it
 * is taken nobody else can run or approve a tool.
 */
export type ToolPermission = "tools.execute" | "tools.approve";
export const TOOL_PERMISSIONS: readonly ToolPermission[] = ["tools.execute", "tools.approve"];

export const ROLE_TOOL_PERMISSIONS: Record<Role, readonly ToolPermission[]> = {
  platform_admin: ["tools.execute", "tools.approve"],
  org_admin: [],
  org_member: [],
  support_agent: [],
  service: [],
};

export function toolPermissionsForRoles(roles: readonly Role[]): Set<ToolPermission> {
  const out = new Set<ToolPermission>();
  for (const role of roles) {
    for (const permission of ROLE_TOOL_PERMISSIONS[role] ?? []) out.add(permission);
  }
  return out;
}

export function permissionsForRoles(roles: readonly Role[]): Set<Permission> {
  const out = new Set<Permission>();
  for (const role of roles) {
    for (const permission of ROLE_PERMISSIONS[role] ?? []) out.add(permission);
  }
  return out;
}

export function isSessionActive(session: Session, now: Date): boolean {
  if (session.revoked_at !== null) return false;
  return new Date(session.expires_at).getTime() > now.getTime();
}
