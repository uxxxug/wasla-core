/**
 * What the schema does when a referenced row is deleted, and the four places
 * CORE deletes a row at all (three until milestone 33 gave an idempotency claim
 * a way to be given back).
 *
 * The four parity cycles — uniqueness, checks, foreign keys, triggers — each
 * closed a family of rules about rows that exist, and each ended with the same
 * sentence in its "what this cycle did not do": the reference backend does not
 * model referential actions, and the delete halves of the append-only triggers
 * are *unreachable* rather than enforced. Unreachable is a fact about today's
 * ports, and nothing in the repository kept it true. This file is what keeps it
 * true.
 *
 * Two declarations, both checked against the live catalog rather than trusted:
 *
 * 1. `REFERENTIAL_ACTIONS` — the `ON DELETE` and `ON UPDATE` action of every
 *    foreign key. 29 of the 30 are `NO ACTION`, which the reference backend
 *    models correctly by doing nothing: a delete that would orphan a child is
 *    refused by the database, and in memory there is no delete to refuse.
 *    Exactly one is `CASCADE`, and it is declared as **not modelled**, with the
 *    reason it does not need to be.
 * 2. `DELETE_PATHS` — every place in `src/` that removes a row, with the reason
 *    each is safe. "Safe" is not an opinion here: it means the table it touches
 *    is neither the parent nor the child of any foreign key and carries no
 *    trigger, which `tests/delete-parity.test.ts` asserts against
 *    `pg_constraint` and `pg_trigger`.
 *
 * What this file deliberately does **not** do is add a delete path of its own
 * accord. CORE's
 * audit entries, ledger entries, usage records and reputation signals are
 * append-only by design and the schema has triggers saying so; the work here is
 * to make that design enforced, not to weaken it so a cascade becomes
 * observable.
 */

/** The referential actions Postgres can take, as the catalog spells them. */
export type ReferentialAction = "no action" | "restrict" | "cascade" | "set null" | "set default";

/** `pg_constraint.confdeltype` / `confupdtype` → the action it stands for. */
export const ACTION_CODES: Readonly<Record<string, ReferentialAction>> = {
  a: "no action",
  r: "restrict",
  c: "cascade",
  n: "set null",
  d: "set default",
};

export interface ReferentialActionRule {
  readonly onDelete: ReferentialAction;
  readonly onUpdate: ReferentialAction;
  /**
   * Whether the reference backend reproduces the action.
   *
   * `true` is only honest for an action the reference backend can actually
   * take. `false` requires `why`, and the parity suite additionally requires
   * that no delete path reaches the parent table — an unmodelled action that a
   * caller could trigger is a difference between the backends, not an
   * exemption.
   */
  readonly modelled: boolean;
  readonly why?: string;
  /**
   * The port operations that reproduce a non-default action, by name.
   *
   * `modelled: true` with a `cascade` used to be a contradiction: the reference
   * backend had no cascade, so the flag could only be a mistake. Migration 0023
   * produces the first honest exception — `deleteCircle` removes each seat
   * itself, on both backends, in the same transaction as the circle — and an
   * exception has to be narrower than the rule it bends. Naming the operations
   * here is what makes it checkable: the parity suite requires each name to be
   * a method a port actually exposes, requires the child table to be a declared
   * delete path, and runs a behavioural test on both backends asserting the
   * rows the database would cascade are gone afterwards.
   */
  readonly reproduced_by?: readonly string[];
}

/**
 * The action of every foreign key in the schema.
 *
 * `NO ACTION` is not "nothing happens": it is the database refusing a delete
 * that would leave a child pointing at nothing. The reference backend matches
 * that by construction, because it offers no way to delete the parent — which
 * is precisely the claim the delete-path gates below make enforceable.
 */
const NO_ACTION: ReferentialActionRule = {
  onDelete: "no action",
  onUpdate: "no action",
  modelled: true,
};

/**
 * A cascade the reference backend does not reproduce — and does not need to,
 * because the parent it would cascade from is never deleted by a caller.
 *
 * Spelled once rather than eleven times: the reason is a property of the
 * family (no port deletes an identity or a circle through this key), and
 * repeating it per key would make the list look longer than the claim.
 */
const CASCADE_UNMODELLED: ReferentialActionRule = {
  onDelete: "cascade",
  onUpdate: "no action",
  modelled: false,
  why: "the parent is an identity (or a circle's own row), and no port operation deletes one: `IdentityRepository` offers no delete, and a circle is removed with its seats rather than from under them. The parity suite asserts that absence, so an identity delete added later fails there instead of silently diverging between the backends.",
};

const SET_NULL_UNMODELLED: ReferentialActionRule = {
  onDelete: "set null",
  onUpdate: "no action",
  modelled: false,
  why: "the column is nullable exactly so an erased identity leaves the record behind with no name on it — a consent that happened still happened, and an invitation sent still occupies its count. Nothing deletes an identity today, so the action is declared rather than exercised.",
};

export const REFERENTIAL_ACTIONS: Readonly<Record<string, ReferentialActionRule>> = {
  // ---- geography ---------------------------------------------------------
  region_country_code_fkey: NO_ACTION,
  city_country_code_fkey: NO_ACTION,
  city_region_id_fkey: NO_ACTION,
  service_area_city_id_fkey: NO_ACTION,
  service_area_country_code_fkey: NO_ACTION,
  // Migration 0029. Nothing deletes reference geography or an import record.
  country_source_import_id_fkey: NO_ACTION,
  region_source_import_id_fkey: NO_ACTION,
  city_source_import_id_fkey: NO_ACTION,
  district_city_id_fkey: NO_ACTION,
  district_country_code_fkey: NO_ACTION,
  district_source_import_id_fkey: NO_ACTION,
  // Migration 0031. Nothing deletes a governorate either.
  city_governorate_id_fkey: NO_ACTION,
  governorate_region_id_fkey: NO_ACTION,
  governorate_country_code_fkey: NO_ACTION,
  governorate_source_import_id_fkey: NO_ACTION,

  // ---- identity ----------------------------------------------------------
  identity_canonical_identity_id_fkey: NO_ACTION,
  identity_link_identity_id_fkey: NO_ACTION,
  account_link_identity_id_fkey: NO_ACTION,
  // A review case is evidence: no delete path touches it, and the rows it
  // names cannot leave it pointing at nothing.
  account_link_review_case_existing_account_link_id_fkey: NO_ACTION,
  account_link_review_case_existing_identity_id_fkey: NO_ACTION,
  account_link_review_case_claimed_identity_id_fkey: NO_ACTION,
  account_link_review_case_assigned_reviewer_principal_id_fkey: NO_ACTION,
  account_link_review_case_resolved_by_principal_id_fkey: NO_ACTION,
  identity_public_handle_identity_id_fkey: NO_ACTION,
  principal_identity_id_fkey: NO_ACTION,
  session_principal_id_fkey: NO_ACTION,
  membership_principal_id_fkey: NO_ACTION,
  membership_organization_id_fkey: NO_ACTION,

  // ---- money -------------------------------------------------------------
  payment_authorization_wallet_id_fkey: NO_ACTION,
  ledger_transaction_authorization_id_fkey: NO_ACTION,
  ledger_entry_transaction_id_fkey: NO_ACTION,

  // ---- finance books (migration 0030) ------------------------------------
  finance_journal_reverses_journal_id_fkey: NO_ACTION,
  finance_journal_previous_journal_id_fkey: NO_ACTION,
  finance_journal_line_journal_id_fkey: NO_ACTION,
  finance_journal_line_account_id_fkey: NO_ACTION,
  // ---- finance documents (migration 0032) ----------------------------------
  finance_document_related_document_id_fkey: NO_ACTION,
  finance_document_follows_document_id_fkey: NO_ACTION,
  finance_document_resolves_document_id_fkey: NO_ACTION,
  finance_document_journal_id_fkey: NO_ACTION,
  finance_provider_event_document_id_fkey: NO_ACTION,

  // ---- subscriptions -----------------------------------------------------
  subscription_plan_id_fkey: NO_ACTION,
  subscription_wallet_id_fkey: NO_ACTION,
  subscription_period_subscription_id_fkey: NO_ACTION,
  subscription_period_authorization_id_fkey: NO_ACTION,
  usage_record_period_id_fkey: NO_ACTION,
  plan_grant_plan_id_fkey: {
    onDelete: "cascade",
    onUpdate: "no action",
    modelled: false,
    why: "the only non-default action in the schema, and the reference backend models no cascade at all. It does not have to: a cascade is only observable if a plan can be deleted, and no port operation deletes a plan — `SubscriptionRepository` offers insertPlan, updatePlan and three reads. The parity suite asserts that absence rather than restating this sentence, so adding a plan delete fails here instead of silently diverging. Note also what the schema is saying: grants belong to the plan and have no life without it, which is why the cascade is right in SQL and why the immutability trigger, not a delete, is what protects them while the plan is offered.",
  },

  // ---- fulfillment -------------------------------------------------------
  fulfillment_organization_id_fkey: NO_ACTION,
  fulfillment_payment_authorization_id_fkey: NO_ACTION,

  // ---- eventing ----------------------------------------------------------
  event_delivery_event_id_fkey: NO_ACTION,
  event_delivery_subscription_id_fkey: NO_ACTION,

  // ---- notifications -----------------------------------------------------
  notification_recipient_identity_id_fkey: NO_ACTION,
  notification_recipient_organization_id_fkey: NO_ACTION,
  notification_recipient_id_fkey: NO_ACTION,
  notification_organization_id_fkey: NO_ACTION,
  notification_event_id_fkey: NO_ACTION,

  // ---- reputation --------------------------------------------------------
  reputation_signal_organization_id_fkey: NO_ACTION,

  // ---- trust -------------------------------------------------------------
  // The graph is the first family of tables in the schema whose rows CORE
  // removes on purpose, and its keys split three ways.
  //
  // The two directions of a relationship, a circle's owner, a member's own
  // identity and both sides of an endorsement are `CASCADE` on an erased
  // identity. None of them is modelled, and none has to be: no port operation
  // deletes an identity, so the cascade has nothing to fire on. The gate below
  // asserts that absence rather than restating this paragraph.
  trust_relationship_owner_identity_id_fkey: CASCADE_UNMODELLED,
  trust_relationship_counterpart_identity_id_fkey: CASCADE_UNMODELLED,
  trust_circle_owner_identity_id_fkey: CASCADE_UNMODELLED,
  trust_circle_member_member_identity_id_fkey: CASCADE_UNMODELLED,
  trust_endorsement_endorser_identity_id_fkey: CASCADE_UNMODELLED,
  trust_endorsement_subject_identity_id_fkey: CASCADE_UNMODELLED,
  trust_consent_log_actor_identity_id_fkey: SET_NULL_UNMODELLED,
  trust_consent_log_subject_identity_id_fkey: SET_NULL_UNMODELLED,
  trust_circle_member_invited_by_identity_id_fkey: SET_NULL_UNMODELLED,
  // The one trust key whose action *is* modelled, because the operation that
  // fires it exists: `deleteCircle` removes the members itself on both
  // backends, so a circle never disappears leaving a seat behind. Postgres
  // would do that from the cascade; the reference store does it with the same
  // explicit loop. The two agree on the state after the delete, which is the
  // only thing an observable action can be judged by.
  trust_circle_member_circle_id_fkey: {
    onDelete: "cascade",
    onUpdate: "no action",
    modelled: true,
    reproduced_by: ["deleteCircle"],
  },
};

/**
 * Every place in `src/` a row is removed, and why each one is safe.
 *
 * Four since milestone 33, three before it, measured by reading the source
 * rather than by recalling it. Safety here has a testable meaning: the table is
 * neither a foreign-key parent nor a child, and carries no trigger — so there
 * is nothing to cascade, nothing to orphan, and no append-only rule to break.
 */
export interface DeletePath {
  /** The table the row is removed from. */
  readonly table: string;
  /** Where in the source, for a reader who wants to check the claim. */
  readonly where: readonly string[];
  /** Why removing a row there cannot break a referential rule. */
  readonly why: string;
}

export const DELETE_PATHS: readonly DeletePath[] = [
  {
    table: "inbox",
    where: ["src/platform/eventing/pg-inbox.ts", "src/platform/eventing/inbox.ts"],
    why: "releasing a consumer's claim on an event it failed to handle, so the next delivery can claim it again. The inbox is a claim ledger keyed by (consumer, event_id) and nothing references it: it is neither a parent nor a child of any foreign key and has no trigger. Removing the claim is the operation — keeping the row would make a retry impossible, which is the opposite of the at-least-once guarantee.",
  },
  {
    table: "rate_limit_counter",
    where: ["src/platform/http/pg-rate-limit.ts", "src/platform/http/rate-limit.ts"],
    why: "pruning windows that have closed. A counter is derived, bounded and reconstructible from the next request; no key references it and no trigger fires on it. Keeping closed windows would grow the table without bound for no reader.",
  },
  {
    table: "idempotency_key",
    where: ["src/platform/http/pg-retry.ts", "src/platform/http/retry.ts"],
    why: "releasing an idempotency claim the handler did not earn: milestone 33 writes the row *before* the work so that one of two concurrent twins wins the right to do it, and a handler that then refuses or throws must give the key back, because a caller told its body was invalid has to be able to correct it and resend under the same key. Deleted rather than marked, because `RetryState` has two states and no third — a row meaning 'nobody is doing this and there is no answer' would make the absence of a record two things to check instead of one, and the primary key could no longer be the arbiter of the claim. Safe in the testable sense: the table is neither a foreign-key parent nor a child (`reference-keys.ts` deliberately holds no key for it) and carries no trigger, so there is nothing to cascade, nothing to orphan and no append-only rule to break. It is also not an audit trail: a released claim recorded no answer, and `audit_entry` holds what CORE did.",
  },
  {
    table: "trust_relationship",
    where: ["src/modules/trust/pg-repository.ts", "src/modules/trust/repository.ts"],
    why: "withdrawing a decision about a person: blocking is undone, a restriction lifted, a saved contact dropped, all of which leave the pair at `none` — and `none` is the absence of a row, not a fourth state that every reader would have to remember to treat as one. The row is a child of `identity` twice over and the parent of nothing, so removing it can orphan no one and cascade to nobody; its keys are `ON DELETE CASCADE` only because an erased identity must not leave a row naming it.",
  },
  {
    table: "trust_circle_member",
    where: ["src/modules/trust/pg-repository.ts", "src/modules/trust/repository.ts"],
    why: "removing a seat: leaving a circle, being removed from one, declining an invitation, and the cascade a severing writes across shared circles. A seat is a live invitation or a membership and nothing else, so a seat that is neither is not a state worth keeping — the consent log is what remembers the invitation was sent, and it is append-only. The row is a child of the circle and of both identities and the parent of nothing: deleting it orphans nothing.",
  },
  {
    table: "trust_circle",
    where: ["src/modules/trust/pg-repository.ts", "src/modules/trust/repository.ts"],
    why: "deleting a circle its owner made. The seats go first, in the same transaction and on both backends, so the cascade on `trust_circle_member_circle_id_fkey` never fires on a row the reference store left behind. The circle is a child of `identity` (never deleted) and the parent only of the seats this path removes at the same time, which is why the delete gate accepts it: every key pointing at it is `CASCADE`.",
  },
  {
    table: "trust_endorsement",
    where: ["src/modules/trust/pg-repository.ts", "src/modules/trust/repository.ts"],
    why: "withdrawing an endorsement, or clearing both consents when a block severs the relationship. Hiding is not a delete — `subject_revoked_at` is a column — but giving again after a withdrawal starts a new endorsement, and a row with no standing consent on either side has nothing left to read. A child of two identities, the parent of nothing.",
  },
  {
    table: "*",
    where: ["src/platform/persistence/transaction.ts"],
    why: "`InMemoryTransactionBoundary` unwinding a write on rollback: a row the journal recorded as absent before the scope began is removed to restore that state. This is not a delete a caller can reach and it deletes nothing that existed at the start of the transaction, which is what makes the foreign-key registry safe to read live maps — a rolled-back parent stops satisfying a key at the moment it stops existing.",
  },
];

/**
 * Keys the schema declares that `FOREIGN_KEYS` does not restate.
 *
 * One, and it is not an oversight: `ledger_entry_transaction_id_fkey` is exempt
 * from the reference-backend rules because entries are not a row table of their
 * own there — `insertTransaction` takes the header with its entries nested — so
 * there is no map to declare a rule against. Its referential action still has
 * to be declared and still has to match the catalog, because a migration
 * turning it into `ON DELETE CASCADE` would change what the database does to
 * entries when a transaction is deleted whether or not the reference backend
 * has a rule for the key.
 */
export const KEYS_WITHOUT_A_REFERENCE_RULE: readonly string[] = [
  "ledger_entry_transaction_id_fkey",
];

/** Tables a delete path may touch, `*` excluded: it is the rollback path. */
export function deletableTables(): readonly string[] {
  return DELETE_PATHS.map((path) => path.table)
    .filter((table) => table !== "*")
    .sort();
}

/** Keys whose action the reference backend does not reproduce. */
export function unmodelledActions(): readonly string[] {
  return Object.entries(REFERENTIAL_ACTIONS)
    .filter(([, rule]) => !rule.modelled)
    .map(([constraint]) => constraint)
    .sort();
}
