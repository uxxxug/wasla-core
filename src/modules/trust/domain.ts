/**
 * The trust network: who a person keeps, and who may see what about them.
 *
 * Imported from MOVE's `WR-64` (ADR 0326) rather than invented here, because
 * the rules had already been settled — six relationship levels with a fixed
 * precedence, circles as invitation-only personal groups, endorsements that
 * need two separate consents. What changes on the way in is the vocabulary:
 * MOVE's `driver`/`rider` do not appear anywhere in this module. CORE knows an
 * `identity_id` and a `wasla_code`; a role badge is a fact belonging to the
 * system that issues it, and copying it here would make CORE the second owner
 * of a word it does not define.
 *
 * Two rules from MOVE are load-bearing and are stated once, here:
 *
 *  - **No block oracle.** Everything a viewer may not see answers `NOT_FOUND`,
 *    with the same body: a code nobody holds, a blocked account, an erased
 *    one, a service account (a principal that is a system, not a person), and
 *    a person who blocked the viewer are indistinguishable from outside. A refusal that says *why* is a refusal
 *    that leaks the fact the block existed to hide.
 *
 *  - **Nothing is inferred about consent.** An endorsement is two consents that
 *    can each be withdrawn alone; a circle membership exists only after the
 *    invitee accepts. CORE never treats silence as agreement.
 *
 * What is deliberately not here: a composite trust score. Reputation signals
 * and their derived standing live in `modules/reputation` (ADR 0015); this
 * module answers the social graph, not a number.
 */

import { invalid } from "../../platform/errors.js";
import { parsePublicHandle } from "../identity-access/public-handle.js";

/** Limits set by the owner on 2026-11-30, carried over unchanged. */
export const TRUST_LIMITS = Object.freeze({
  circlesPerOwner: 20,
  membersPerCircle: 50,
  invitesPerDay: 20,
  circleNameMax: 40,
  inviteNoteMax: 140,
  inviteTtlDays: 7,
});

/**
 * The level a viewer holds towards a person, highest first.
 *
 * `ACTIVE_ENGAGEMENT` and `VERIFIED_COUNTERPART` are unreachable until the
 * engagement projection lands (it arrives as events from MOVE, never as a read
 * across databases). They stay in the vocabulary so the ladder is stated in
 * one place rather than growing a second case later.
 */
export const RELATIONSHIP_LEVELS = [
  "BLOCKED",
  "RESTRICTED",
  "ACTIVE_ENGAGEMENT",
  "CIRCLE_MEMBER",
  "VERIFIED_COUNTERPART",
  "REQUEST_PENDING",
  "SAVED_CONTACT",
  "NONE",
] as const;
export type RelationshipLevel = (typeof RELATIONSHIP_LEVELS)[number];

/** What a person may set about themselves. The derived levels are not writable. */
export const WRITABLE_RELATIONSHIP_STATES = ["saved", "restricted", "blocked", "none"] as const;
export type WritableRelationshipState = (typeof WRITABLE_RELATIONSHIP_STATES)[number];

export type TrustCommand =
  | { readonly command: "relationship.set"; readonly wasla_code: string; readonly state: WritableRelationshipState }
  | { readonly command: "circle.create"; readonly name: string }
  | { readonly command: "circle.delete"; readonly circle_id: string }
  | { readonly command: "circle.invite"; readonly circle_id: string; readonly wasla_code: string; readonly note?: string }
  | { readonly command: "circle.respond"; readonly circle_id: string; readonly action: "accept" | "decline" }
  | { readonly command: "circle.leave"; readonly circle_id: string }
  | { readonly command: "circle.remove_member"; readonly circle_id: string; readonly wasla_code: string }
  | { readonly command: "circle.notification_policy"; readonly circle_id: string; readonly policy: "all" | "important" | "none" }
  | { readonly command: "endorsement.give" | "endorsement.revoke"; readonly wasla_code: string }
  | { readonly command: "endorsement.display" | "endorsement.hide"; readonly wasla_code: string };

export type TrustCommandName = TrustCommand["command"];

/**
 * Every reason a command can be refused. Closed: a reason outside this list is
 * a defect in the repository, not an answer to a caller, so it surfaces as
 * `unavailable` rather than as an invented word.
 */
export const COMMAND_REASONS = [
  "NOT_FOUND",
  "SELF",
  "INVALID",
  "ACTOR_UNAVAILABLE",
  "CIRCLE_NOT_FOUND",
  "CIRCLE_LIMIT",
  "MEMBER_LIMIT",
  "DAILY_INVITE_LIMIT",
  "NOT_ELIGIBLE",
  "ALREADY_MEMBER",
  "ALREADY_INVITED",
  "NOT_A_MEMBER",
  "ENDORSEMENT_NOT_FOUND",
] as const;
export type TrustCommandReason = (typeof COMMAND_REASONS)[number];

export interface TrustCommandOutcome {
  readonly ok: boolean;
  readonly reason?: string;
  readonly level?: string;
  readonly circle_id?: string;
}

export interface Relationship {
  readonly owner_identity_id: string;
  readonly counterpart_identity_id: string;
  readonly state: Exclude<WritableRelationshipState, "none">;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface Circle {
  readonly circle_id: string;
  readonly owner_identity_id: string;
  readonly name: string;
  readonly circle_type: "personal_group";
  readonly created_at: string;
}

export interface CircleMember {
  readonly circle_id: string;
  readonly member_identity_id: string;
  readonly status: "invited" | "active";
  readonly invited_by_identity_id: string | null;
  readonly note: string | null;
  readonly hidden_from_member: boolean;
  readonly invited_at: string;
  readonly expires_at: string | null;
  readonly joined_at: string | null;
  readonly notification_policy: "all" | "important" | "none";
}

export interface ConsentEntry {
  /** The row's own key. Minted by the service, so both backends store the same id. */
  readonly consent_id: string;
  readonly circle_id: string | null;
  readonly actor_identity_id: string | null;
  readonly subject_identity_id: string | null;
  readonly action: string;
  readonly created_at: string;
}

export interface Endorsement {
  readonly endorser_identity_id: string;
  readonly subject_identity_id: string;
  readonly endorser_consented_at: string;
  readonly subject_consented_at: string | null;
  readonly endorser_revoked_at: string | null;
  readonly subject_revoked_at: string | null;
  readonly updated_at: string;
}

/** What the graph needs to know about a person. Never a role, never a phone number. */
export interface TrustIdentity {
  readonly identity_id: string;
  readonly wasla_code: string;
  readonly display_name: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isCircleId(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

function record(body: unknown): Record<string, unknown> | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  return body as Record<string, unknown>;
}

/** Canonical `WSL-` code, or `null` for anything that is not one. Never "fixed up". */
export function canonicalCode(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 32) return null;
  const parsed = parsePublicHandle(value.trim());
  return parsed.ok ? parsed.wasla_code : null;
}

function exactKeys(body: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(body).every((key) => allowed.includes(key));
}

function boundedText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || Array.from(trimmed).length > max) return null;
  return trimmed;
}

/**
 * Validates `POST /v1/trust/commands`. `null` is every undeclared shape — an
 * extra key, an unknown command, a value outside its list, an oversized name.
 * A malformed code answers `"NOT_FOUND"`, not `null`: the refusal must not
 * distinguish "defective code" from "code naming nobody".
 */
export function parseTrustCommand(body: unknown): TrustCommand | "NOT_FOUND" | null {
  const input = record(body);
  if (input === null || typeof input.command !== "string") return null;
  const circleId = input.circle_id;
  const needsCode = (): string | "NOT_FOUND" => canonicalCode(input.wasla_code) ?? "NOT_FOUND";

  switch (input.command) {
    case "relationship.set": {
      if (!exactKeys(input, ["command", "wasla_code", "state"])) return null;
      const state = input.state;
      if (
        typeof state !== "string" ||
        !(WRITABLE_RELATIONSHIP_STATES as readonly string[]).includes(state)
      )
        return null;
      const code = needsCode();
      if (code === "NOT_FOUND") return code;
      return {
        command: "relationship.set",
        wasla_code: code,
        state: state as WritableRelationshipState,
      };
    }
    case "circle.create": {
      if (!exactKeys(input, ["command", "name"])) return null;
      const name = boundedText(input.name, TRUST_LIMITS.circleNameMax);
      return name === null ? null : { command: "circle.create", name };
    }
    case "circle.delete":
    case "circle.leave": {
      if (!exactKeys(input, ["command", "circle_id"]) || !isCircleId(circleId)) return null;
      return { command: input.command, circle_id: circleId };
    }
    case "circle.invite": {
      if (!exactKeys(input, ["command", "circle_id", "wasla_code", "note"]) || !isCircleId(circleId))
        return null;
      let note: string | undefined;
      if (input.note !== undefined && input.note !== "") {
        const bounded = boundedText(input.note, TRUST_LIMITS.inviteNoteMax);
        if (bounded === null) return null;
        note = bounded;
      }
      const code = needsCode();
      if (code === "NOT_FOUND") return code;
      return note === undefined
        ? { command: "circle.invite", circle_id: circleId, wasla_code: code }
        : { command: "circle.invite", circle_id: circleId, wasla_code: code, note };
    }
    case "circle.respond": {
      if (!exactKeys(input, ["command", "circle_id", "action"]) || !isCircleId(circleId)) return null;
      if (input.action !== "accept" && input.action !== "decline") return null;
      return { command: "circle.respond", circle_id: circleId, action: input.action };
    }
    case "circle.remove_member": {
      if (!exactKeys(input, ["command", "circle_id", "wasla_code"]) || !isCircleId(circleId))
        return null;
      const code = needsCode();
      if (code === "NOT_FOUND") return code;
      return { command: "circle.remove_member", circle_id: circleId, wasla_code: code };
    }
    case "circle.notification_policy": {
      if (!exactKeys(input, ["command", "circle_id", "policy"]) || !isCircleId(circleId)) return null;
      const policy = input.policy;
      if (policy !== "all" && policy !== "important" && policy !== "none") return null;
      return { command: "circle.notification_policy", circle_id: circleId, policy };
    }
    case "endorsement.give":
    case "endorsement.revoke":
    case "endorsement.display":
    case "endorsement.hide": {
      if (!exactKeys(input, ["command", "wasla_code"])) return null;
      const code = needsCode();
      if (code === "NOT_FOUND") return code;
      return { command: input.command, wasla_code: code };
    }
    default:
      return null;
  }
}

/** An unknown level closes to `NONE`: no level is shown that CORE did not decide. */
export function levelOf(value: unknown): RelationshipLevel {
  return typeof value === "string" && (RELATIONSHIP_LEVELS as readonly string[]).includes(value)
    ? (value as RelationshipLevel)
    : "NONE";
}

/** What the viewer may do at a level — fail-closed: the unknown neither writes nor sees. */
export function relationshipPolicy(level: RelationshipLevel): {
  readonly writable: boolean;
  readonly visibility: "card" | "none";
} {
  if (level === "BLOCKED") return { writable: false, visibility: "none" };
  if (level === "RESTRICTED") return { writable: false, visibility: "card" };
  return { writable: true, visibility: "card" };
}

/** The levels at which endorsing makes sense: there is a real relationship to speak from. */
export const ENDORSABLE_LEVELS: readonly RelationshipLevel[] = [
  "CIRCLE_MEMBER",
  "VERIFIED_COUNTERPART",
  "ACTIVE_ENGAGEMENT",
];

export function assertTrustCommandName(name: string): TrustCommandName {
  const known = [
    "relationship.set",
    "circle.create",
    "circle.delete",
    "circle.invite",
    "circle.respond",
    "circle.leave",
    "circle.remove_member",
    "circle.notification_policy",
    "endorsement.give",
    "endorsement.revoke",
    "endorsement.display",
    "endorsement.hide",
  ] as const;
  if (!(known as readonly string[]).includes(name)) throw invalid("unknown trust command");
  return name as TrustCommandName;
}
