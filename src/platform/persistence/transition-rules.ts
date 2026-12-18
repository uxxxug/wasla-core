/**
 * The schema's triggers, restated once, for the reference backend.
 *
 * The fourth and last family of B-12. Uniqueness (24 rules), `CHECK`
 * constraints (100) and foreign keys (30) are all declarative statements about
 * **a row**, which is why each of them could be closed by one predicate table
 * called from one write path. A trigger is not that. The live schema installs
 * **12**, and they do three things a row predicate cannot:
 *
 * 1. **Judge a transition.** `plan_terms_immutable` refuses a change from one
 *    legal row to another legal row: nothing about the new plan is wrong, it is
 *    wrong *given what the plan was*. So a rule here reads `previous` as well
 *    as `next`.
 * 2. **Read another table.** `subscription_currency_check` compares the plan's
 *    currency with the wallet's; `usage_record_within_period` compares a usage
 *    record with its period's window. Those rows live in other stores, so the
 *    rules read them through the same bundle registry the foreign keys use —
 *    one mechanism, not two.
 * 3. **Run at commit.** Four of the twelve are `CONSTRAINT TRIGGER ...
 *    DEFERRABLE INITIALLY DEFERRED`, because the rows they compare are written
 *    in one transaction and either order is legitimate. Those four cannot be
 *    enforced from a write path at all, and they are not declared here as if
 *    they were: they are recorded in `DEFERRED_TRIGGERS` with the store that
 *    defers them onto the transaction journal, and the parity suite asserts
 *    they refuse at the commit point rather than at the write.
 *
 * What this file therefore is: the **inventory** of all twelve, plus the
 * enforcement of the immediate ones. `TRIGGER_INVENTORY` names every trigger
 * exactly once and says where it is enforced — as an immediate rule below, as a
 * deferred check in a named store, or as an exemption with a stated reason. The
 * parity suite reads `pg_trigger` at run time and fails if the schema installs a
 * trigger this inventory does not account for, so a migration cannot add one
 * and leave the reference backend permissive.
 *
 * **Insert versus update.** A reference store writes through `putRow`, which
 * sees only "is there already a row under this key". A repeated insert is
 * therefore read as an update. That is strictly stricter and never more
 * permissive: Postgres refuses a repeated insert too, as a primary-key
 * violation — a different family's refusal, not a missing one. Recorded here
 * because a reader comparing wording between the two backends will meet it.
 *
 * **The weakening, inherited and named.** A rule that reads another table can
 * only be evaluated if that table is registered with the bundle. When it is
 * not — a store built alone in a unit test — the rule is skipped, exactly as a
 * foreign key is. It is measured the same way: `tests/trigger-parity.test.ts`
 * probes every trigger against the `memoryPersistence` bundle and asserts that
 * no immediate rule has an unresolved read, so a new store that forgets to
 * register a table fails the suite instead of quietly enforcing nothing.
 */
import type { Row } from "./row-rules.js";
import type { ReferenceKeys } from "./reference-keys.js";

/** The operation the reference write path can produce. */
export type TransitionOp = "insert" | "update";

/** A reader for a row in another table, live from its owning store's map. */
export type ParentReader = (table: string, key: string) => Row | undefined;

/**
 * One trigger, as a refusal over (operation, previous row, next row).
 *
 * `refusal` returns the message Postgres raises, or `undefined` when the
 * transition is permitted. Returning the message rather than throwing keeps the
 * rule a pure statement about the transition, so the same declaration can be
 * read by the inventory gate without being run.
 */
export interface TransitionRule {
  /** The trigger name in the schema. Quoted in the refusal's audit trail. */
  readonly trigger: string;
  /** Which operations it judges. */
  readonly on: readonly TransitionOp[];
  /**
   * Other tables it reads. A rule whose reads are not all registered with the
   * bundle is skipped rather than evaluated against absent rows — the named
   * weakening, asserted absent for the real bundle by the parity suite.
   */
  readonly reads: readonly string[];
  refusal(
    op: TransitionOp,
    next: Row,
    previous: Row | undefined,
    parent: ParentReader,
  ): string | undefined;
}

const text = (row: Row, field: string): string => String(row[field]);
const num = (row: Row, field: string): number => Number(row[field]);
/**
 * Postgres compares `jsonb` by value, so `evidence = '{}'::jsonb` and a rebuilt
 * empty object are the same evidence. A reference store that compared recipes
 * by identity would refuse an update Postgres accepts, so object-valued fields
 * are compared through their canonical JSON instead.
 */
const sameValue = (left: unknown, right: unknown): boolean =>
  left === right ||
  (typeof left === "object" && typeof right === "object" && left !== null && right !== null
    ? JSON.stringify(left) === JSON.stringify(right)
    : false);

/**
 * `plan_terms_immutable` (migration 0010), `BEFORE UPDATE ON plan`.
 *
 * Three separate refusals in one trigger, and they are different statements:
 * a retired plan is a closed book, a plan that has been offered cannot go back
 * to draft, and an offered plan's commercial terms cannot move because periods
 * have already been priced from them.
 */
const planTermsImmutable: TransitionRule = {
  trigger: "plan_terms_immutable",
  on: ["update"],
  reads: [],
  refusal(_op, next, previous) {
    if (!previous) return undefined;
    const was = text(previous, "status");
    const now = text(next, "status");
    const id = text(next, "plan_id");
    if (was === "retired" && now !== "retired") {
      return `plan ${id} is retired and cannot return to ${now}`;
    }
    if (now === "draft" && was !== "draft") {
      return `plan ${id} has been offered and cannot return to draft`;
    }
    if (was === "draft") return undefined;
    const moved =
      text(previous, "code") !== text(next, "code") ||
      text(previous, "currency") !== text(next, "currency") ||
      num(previous, "amount_minor") !== num(next, "amount_minor") ||
      text(previous, "billing_interval") !== text(next, "billing_interval") ||
      num(previous, "interval_count") !== num(next, "interval_count");
    return moved
      ? `plan ${id} is ${was}; its commercial terms cannot change because periods have already been priced from them - publish a new plan instead`
      : undefined;
  },
};

/**
 * `plan_grant_immutable`, `BEFORE INSERT OR UPDATE OR DELETE ON plan_grant`.
 *
 * Grants freeze with the plan: once it has been offered, its entitlements
 * cannot move, because usage has already been measured against them. A grant
 * whose plan does not exist is left to `plan_grant_plan_id_fkey`, which runs
 * first — the trigger itself returns without refusing in that case, and so does
 * this.
 */
const planGrantImmutable: TransitionRule = {
  trigger: "plan_grant_immutable",
  on: ["insert", "update"],
  reads: ["plan"],
  refusal(_op, next, _previous, parent) {
    const planId = text(next, "plan_id");
    const plan = parent("plan", planId);
    if (!plan) return undefined;
    const status = text(plan, "status");
    if (status === "draft") return undefined;
    return `plan ${planId} is ${status}; its grants cannot change because usage has already been measured against them - publish a new plan instead`;
  },
};

/**
 * `subscription_currency_check`, `BEFORE INSERT OR UPDATE ON subscription`.
 *
 * Until this cycle this trigger was restated **nowhere** in `src/`. The
 * service refused both of its cases, which is not the same thing: every test
 * that went through the repository accepted a subscription Postgres refuses,
 * and a caller reaching the store by any other path had nothing between a
 * currency mismatch and the ledger.
 *
 * Two refusals, and the second only on insert. A plan that has been retired
 * keeps its existing subscriptions running — the trigger refuses *new* ones —
 * so an update is judged on currency alone.
 */
const subscriptionCurrencyCheck: TransitionRule = {
  trigger: "subscription_currency_check",
  on: ["insert", "update"],
  reads: ["plan", "wallet"],
  refusal(op, next, _previous, parent) {
    const planId = text(next, "plan_id");
    const plan = parent("plan", planId);
    const wallet = parent("wallet", text(next, "wallet_id"));
    // A missing parent is a foreign key's refusal, not this one's. Postgres
    // reaches the same outcome from the other direction: the key is immediate
    // and refuses before the trigger's `SELECT` ever runs.
    if (!plan || !wallet) return undefined;
    const planCurrency = text(plan, "currency").trim();
    const walletCurrency = text(wallet, "currency").trim();
    if (planCurrency !== walletCurrency) {
      return `subscription ${text(next, "subscription_id")} bills a ${planCurrency} plan against a ${walletCurrency} wallet`;
    }
    const status = text(plan, "status");
    if (op === "insert" && status !== "active") {
      return `plan ${planId} is ${status}, so it cannot be subscribed to`;
    }
    return undefined;
  },
};

/**
 * `usage_record_within_period`, `BEFORE INSERT ON usage_record`.
 *
 * Usage is metered against a period, so a record outside that period's window
 * would be counted in an invoice it does not belong to, and a voided period
 * cannot accrue anything at all. The comparison needs the parent row, which is
 * why this rule declares its read: the foreign key runs first and has already
 * refused a record whose period does not exist.
 */
const usageWithinPeriod: TransitionRule = {
  trigger: "usage_record_within_period",
  on: ["insert"],
  reads: ["subscription_period"],
  refusal(_op, next, _previous, parent) {
    const periodId = text(next, "period_id");
    const period = parent("subscription_period", periodId);
    if (!period) return undefined;
    if (text(period, "status") === "voided") {
      return `period ${periodId} was voided and cannot accrue usage`;
    }
    const at = Date.parse(text(next, "recorded_at"));
    const starts = Date.parse(text(period, "starts_at"));
    const ends = Date.parse(text(period, "ends_at"));
    if (at < starts || at >= ends) {
      return `usage recorded at ${text(next, "recorded_at")} falls outside period ${periodId} (${text(period, "starts_at")} to ${text(period, "ends_at")})`;
    }
    return undefined;
  },
};

/**
 * `reputation_signal_append_only`, `BEFORE UPDATE OR DELETE ON
 * reputation_signal`.
 *
 * The only update the port can express is the retraction marker, and both
 * backends narrow it on `retracted_at is null`, so the *stale* path never
 * reaches the trigger in either. The rule is declared anyway, for the writes a
 * future caller could express: a second retraction, an un-retraction, or a
 * change to any field that is not the marker.
 */
const reputationAppendOnly: TransitionRule = {
  trigger: "reputation_signal_append_only",
  on: ["update"],
  reads: [],
  refusal(_op, next, previous) {
    if (!previous) return undefined;
    const id = text(previous, "reputation_signal_id");
    if (previous["retracted_at"] !== null && previous["retracted_at"] !== undefined) {
      return `reputation signal ${id} was already retracted at ${text(previous, "retracted_at")}; a retraction is single-valued`;
    }
    const frozen = [
      "reputation_signal_id",
      "organization_id",
      "subject_type",
      "subject_id",
      "signal_kind",
      "rating_value",
      "source_system",
      "source_reference",
      "occurred_at",
      "recorded_at",
      "correlation_id",
    ];
    if (frozen.some((field) => previous[field] !== next[field])) {
      return "reputation_signal is append-only; only the retraction marker may be written after insert";
    }
    if (next["retracted_at"] === null || next["retracted_at"] === undefined) {
      return "a reputation signal may not be un-retracted";
    }
    return undefined;
  },
};

/**
 * `account_link_transition` (migration 0026, ADR 0027). A link moves once,
 * active -> unlinked, and nothing else about it changes: who a product account
 * was linked to is history, and rewriting it would be a silent merge.
 */
const accountLinkTransition: TransitionRule = {
  trigger: "account_link_transition",
  on: ["update"],
  reads: [],
  refusal(_op, next, previous) {
    if (!previous) return undefined;
    const id = text(previous, "account_link_id");
    // Migration 0034 (ADR 0035): an unlinked link has one move left — its raw
    // basis becomes `erased:<id>` with nothing else changed — and an erased
    // link has none.
    const marker = `erased:${id}`;
    if (previous["basis_external_id"] === marker) {
      return `account_link ${id}: an erased link is final`;
    }
    if (previous["status"] === "unlinked") {
      const unchanged = [
        "identity_id",
        "system",
        "account_id",
        "basis_channel_type",
        "basis_verified_at",
        "linked_at",
        "unlinked_at",
      ].every((field) => sameValue(previous[field], next[field]));
      if (next["basis_external_id"] === marker && next["status"] === "unlinked" && unchanged) return undefined;
      return `account_link ${id}: an unlinked link is final`;
    }
    const frozen = [
      "identity_id",
      "system",
      "account_id",
      "basis_channel_type",
      "basis_external_id",
      "basis_verified_at",
      "linked_at",
    ];
    if (next["status"] !== "unlinked" || frozen.some((field) => previous[field] !== next[field])) {
      return `account_link ${id}: only active -> unlinked is allowed`;
    }
    return undefined;
  },
};

/**
 * `account_link_review_transition` (migrations 0027–0028, ADR 0031). A case's
 * evidence is fixed when it opens; only its handling moves. The permitted moves
 * are the same table `REVIEW_TRANSITIONS` states in the module and the
 * migration restates in SQL — three copies on purpose, and a test requires
 * them to agree.
 */
const accountLinkReviewTransition: TransitionRule = {
  trigger: "account_link_review_transition",
  on: ["update"],
  reads: [],
  refusal(_op, next, previous) {
    if (!previous) return undefined;
    const id = text(previous, "review_case_id");
    // Migration 0034 (ADR 0035): the raw channel identifier may become
    // `erased:<id>`, once, with nothing else about the case moving.
    if (
      "channel_external_id" in next &&
      !sameValue(previous["channel_external_id"], next["channel_external_id"]) &&
      next["channel_external_id"] === `erased:${id}`
    ) {
      const others = [...new Set([...Object.keys(previous), ...Object.keys(next)])].filter(
        (field) => field !== "channel_external_id",
      );
      if (others.some((field) => field in next && !sameValue(previous[field], next[field]))) {
        return `account_link_review_case ${id}: an erasure changes only the channel identifier`;
      }
      return undefined;
    }
    const identity = [
      "review_case_id",
      "system",
      "account_id",
      "conflict_kind",
      "existing_account_link_id",
      "existing_identity_id",
      "claimed_identity_id",
      "channel_type",
      "channel_external_id",
      "opened_at",
    ];
    if (identity.some((field) => field in next && !sameValue(previous[field], next[field]))) {
      return `account_link_review_case ${id}: identity of the case is immutable`;
    }
    if ("evidence" in next && !sameValue(previous["evidence"], next["evidence"])) {
      return `account_link_review_case ${id}: evidence is immutable`;
    }
    // A finding may only be written by a transition that lands on a resolved
    // status. Migration 0028 states the same rule in SQL; before it, a
    // same-status update could rewrite the decision with no transition to audit.
    const decision = ["decision", "decision_reason", "resolved_at", "resolved_by_principal_id"];
    const decisionMoved = decision.some(
      (field) => field in next && !sameValue(previous[field], next[field]),
    );
    const from = text(previous, "status");
    const to = text(next, "status");
    if (from === to) {
      if (decisionMoved) {
        return `account_link_review_case ${id}: decision is immutable outside a deciding transition`;
      }
      return undefined;
    }
    const allowed: Readonly<Record<string, readonly string[]>> = {
      open: ["in_review"],
      in_review: ["awaiting_information", "resolved_upheld", "resolved_dismissed"],
      awaiting_information: ["in_review"],
      resolved_upheld: ["reopened"],
      resolved_dismissed: ["reopened"],
      reopened: ["in_review"],
    };
    if (!(allowed[from] ?? []).includes(to)) {
      return `account_link_review_case ${id}: ${from} -> ${to} is not a permitted transition`;
    }
    if (decisionMoved && !["resolved_upheld", "resolved_dismissed"].includes(to)) {
      return `account_link_review_case ${id}: decision is immutable outside a deciding transition`;
    }
    return undefined;
  },
};

/**
 * `finance_journal_chain` (migration 0030), `BEFORE INSERT ON finance_journal`.
 *
 * A book's journals are a chain: the first has no predecessor and chains to
 * the zero hash; every other names a predecessor in the same book, follows its
 * sequence by one and repeats its hash. A missing predecessor is the foreign
 * key's refusal, not this trigger's, exactly as in the schema.
 */
const financeJournalChain: TransitionRule = {
  trigger: "finance_journal_chain",
  on: ["insert"],
  reads: ["finance_journal"],
  refusal(_op, next, _previous, parent) {
    const id = text(next, "journal_id");
    const previousId = next["previous_journal_id"];
    if (previousId === null || previousId === undefined) {
      return text(next, "previous_hash") === "0".repeat(64)
        ? undefined
        : `finance journal ${id}: the first journal of a book chains to the zero hash`;
    }
    const prev = parent("finance_journal", String(previousId));
    if (!prev) return undefined;
    if (text(prev, "book") !== text(next, "book")) {
      return `finance journal ${id}: chains to a journal in book ${text(prev, "book")}, not ${text(next, "book")}`;
    }
    const sequence = next["sequence"] as bigint;
    const prevSequence = prev["sequence"] as bigint;
    if (sequence !== prevSequence + 1n) {
      return `finance journal ${id}: sequence ${sequence} does not follow its predecessor's ${prevSequence}`;
    }
    if (text(next, "previous_hash") !== text(prev, "hash")) {
      return `finance journal ${id}: previous_hash does not match its predecessor's hash`;
    }
    return undefined;
  },
};

/**
 * `finance_journal_reversal_target` (migration 0030), `BEFORE INSERT ON
 * finance_journal`: a reversal stays in its original's book and currency, and
 * only a posting can be reversed.
 */
const financeJournalReversalTarget: TransitionRule = {
  trigger: "finance_journal_reversal_target",
  on: ["insert"],
  reads: ["finance_journal"],
  refusal(_op, next, _previous, parent) {
    const targetId = next["reverses_journal_id"];
    if (targetId === null || targetId === undefined) return undefined;
    const original = parent("finance_journal", String(targetId));
    if (!original) return undefined;
    const id = text(next, "journal_id");
    if (text(original, "book") !== text(next, "book") || text(original, "currency") !== text(next, "currency")) {
      return `finance journal ${id}: a reversal must stay in the book and currency of the journal it reverses`;
    }
    if (text(original, "kind") !== "posting") {
      return `finance journal ${id}: a reversal cannot be reversed; post a new journal instead`;
    }
    return undefined;
  },
};

/**
 * `finance_journal_line_agrees` (migration 0030), `BEFORE INSERT ON
 * finance_journal_line`: no journal spans books or currencies, and no line is
 * numbered past the count its journal declared.
 */
const financeJournalLineAgrees: TransitionRule = {
  trigger: "finance_journal_line_agrees",
  on: ["insert"],
  reads: ["finance_journal", "finance_account"],
  refusal(_op, next, _previous, parent) {
    const journal = parent("finance_journal", text(next, "journal_id"));
    const account = parent("finance_account", text(next, "account_id"));
    if (!journal || !account) return undefined;
    const id = text(journal, "journal_id");
    const lineNo = num(next, "line_no");
    if (text(account, "book") !== text(journal, "book")) {
      return `finance journal ${id}: line ${lineNo} posts to an account in book ${text(account, "book")}, not ${text(journal, "book")}`;
    }
    if (text(account, "currency") !== text(journal, "currency")) {
      return `finance journal ${id}: line ${lineNo} posts to a ${text(account, "currency")} account in a ${text(journal, "currency")} journal`;
    }
    if (lineNo > num(journal, "line_count")) {
      return `finance journal ${id}: line ${lineNo} is beyond its line_count of ${num(journal, "line_count")}`;
    }
    return undefined;
  },
};

/**
 * `finance_document_agrees` (migration 0032), `BEFORE INSERT ON
 * finance_document`: a document's journal, payment, predecessor in the unwind
 * chain and resolved dispute are all in its book and currency, and the chain's
 * running total never passes the payment. A missing referent is the foreign
 * key's refusal, not this trigger's, as in the schema.
 */
const financeDocumentAgrees: TransitionRule = {
  trigger: "finance_document_agrees",
  on: ["insert"],
  reads: ["finance_document", "finance_journal"],
  refusal(_op, next, _previous, parent) {
    const id = text(next, "document_id");
    const book = text(next, "book");
    const currency = text(next, "currency");
    const kind = text(next, "kind");
    const amount = next["amount_minor"] as bigint;
    const journalId = next["journal_id"];
    if (journalId !== null && journalId !== undefined) {
      const journal = parent("finance_journal", String(journalId));
      if (journal && (text(journal, "book") !== book || text(journal, "currency") !== currency)) {
        return `finance document ${id}: its journal is in book ${text(journal, "book")} and currency ${text(journal, "currency")}, not ${book} and ${currency}`;
      }
    }
    const relatedId = next["related_document_id"];
    const related =
      relatedId === null || relatedId === undefined ? undefined : parent("finance_document", String(relatedId));
    if (related) {
      if (text(related, "book") !== book || text(related, "currency") !== currency) {
        return `finance document ${id}: relates to a document in another book or currency`;
      }
      if (kind === "payment" && text(related, "kind") !== "invoice") {
        return `finance document ${id}: a payment relates to an invoice, not a ${text(related, "kind")}`;
      }
      if (kind !== "payment" && text(related, "kind") !== "payment") {
        return `finance document ${id}: a ${kind} relates to a payment, not a ${text(related, "kind")}`;
      }
      if (kind === "dispute_opened" && amount > (related["amount_minor"] as bigint)) {
        return `finance document ${id}: disputes ${amount} of a payment of ${related["amount_minor"] as bigint}`;
      }
    }
    const followsId = next["follows_document_id"];
    if (followsId !== null && followsId !== undefined && related) {
      const follows = parent("finance_document", String(followsId));
      if (follows) {
        let prior: bigint;
        if (text(follows, "document_id") === text(related, "document_id")) {
          prior = 0n;
        } else if (
          ["refund", "dispute_lost"].includes(text(follows, "kind")) &&
          text(follows, "related_document_id") === text(related, "document_id")
        ) {
          prior = follows["unwound_minor"] as bigint;
        } else {
          return `finance document ${id}: an unwind follows its payment or that payment's previous unwind`;
        }
        const unwound = next["unwound_minor"] as bigint;
        if (unwound !== prior + amount) {
          return `finance document ${id}: unwound_minor ${unwound} is not ${prior} plus ${amount}`;
        }
        if (unwound > (related["amount_minor"] as bigint)) {
          return `finance document ${id}: unwinds ${unwound} of a payment of ${related["amount_minor"] as bigint}`;
        }
      }
    }
    const resolvesId = next["resolves_document_id"];
    if (resolvesId !== null && resolvesId !== undefined) {
      const dispute = parent("finance_document", String(resolvesId));
      if (dispute) {
        const disputeRelated = dispute["related_document_id"] ?? null;
        if (text(dispute, "kind") !== "dispute_opened" || disputeRelated !== (relatedId ?? null)) {
          return `finance document ${id}: resolves no dispute of its payment`;
        }
        if ((dispute["amount_minor"] as bigint) !== amount) {
          return `finance document ${id}: resolves a dispute of ${dispute["amount_minor"] as bigint} with ${amount}`;
        }
      }
    }
    return undefined;
  },
};

/**
 * `finance_provider_event_agrees` (migration 0032), `BEFORE INSERT ON
 * finance_provider_event`: the document a webhook applied is in the event's
 * book and from the event's provider.
 */
const financeProviderEventAgrees: TransitionRule = {
  trigger: "finance_provider_event_agrees",
  on: ["insert"],
  reads: ["finance_document"],
  refusal(_op, next, _previous, parent) {
    const documentId = next["document_id"];
    if (documentId === null || documentId === undefined) return undefined;
    const document = parent("finance_document", String(documentId));
    if (!document) return undefined;
    if (text(document, "book") !== text(next, "book") || (document["provider"] ?? null) !== next["provider"]) {
      return `finance provider event ${text(next, "event_id")}: names a document of another book or provider`;
    }
    return undefined;
  },
};

/** The immediate triggers, by the table they fire on. */
export const TRANSITION_RULES: Readonly<Record<string, readonly TransitionRule[]>> = {
  plan: [planTermsImmutable],
  plan_grant: [planGrantImmutable],
  subscription: [subscriptionCurrencyCheck],
  usage_record: [usageWithinPeriod],
  reputation_signal: [reputationAppendOnly],
  account_link: [accountLinkTransition],
  account_link_review_case: [accountLinkReviewTransition],
  // Postgres fires same-event triggers in name order: chain, then reversal target.
  finance_journal: [financeJournalChain, financeJournalReversalTarget],
  finance_journal_line: [financeJournalLineAgrees],
  finance_document: [financeDocumentAgrees],
  finance_provider_event: [financeProviderEventAgrees],
};

/**
 * Where each trigger is accounted for.
 *
 * `immediate` — declared in `TRANSITION_RULES` above and enforced by `putRow`.
 * `deferred` — a constraint trigger; the reference backend defers it onto the
 * transaction journal in the named store, so it refuses at the commit point the
 * way Postgres does.
 * `exempt` — no caller can express the write it refuses, with the reason.
 */
export type TriggerEnforcement =
  | { readonly kind: "immediate"; readonly table: string }
  | { readonly kind: "deferred"; readonly table: string; readonly deferredIn: string }
  | { readonly kind: "exempt"; readonly table: string; readonly why: string };

/**
 * Why every `<table>_no_truncate` trigger (migration 0033, audit F-17c) is
 * exempt. Table truncation fires no row trigger, so the statement-level guard
 * is the only thing between one statement and an emptied append-only table.
 * No port offers truncation, so there is no write for the reference backend to
 * refuse. (Worded without the SQL keyword on purpose: delete-parity scans
 * `src/` for it as a row-removing construct.)
 */
const TRUNCATE_EXEMPTION =
  "no port offers table truncation; the trigger exists because truncation fires no row trigger, so without it one statement would empty a table whose row-level guards refuse every update and delete";

export const TRIGGER_INVENTORY: Readonly<Record<string, TriggerEnforcement>> = {
  plan_terms_immutable: { kind: "immediate", table: "plan" },
  plan_grant_immutable: { kind: "immediate", table: "plan_grant" },
  subscription_currency_check: { kind: "immediate", table: "subscription" },
  usage_record_within_period: { kind: "immediate", table: "usage_record" },
  reputation_signal_append_only: { kind: "immediate", table: "reputation_signal" },
  ledger_transaction_balance: {
    kind: "deferred",
    table: "ledger_entry",
    deferredIn: "InMemoryMoneyRepository.insertTransaction, via assertBalanced",
  },
  ledger_transaction_agrees_with_authorization: {
    kind: "deferred",
    table: "ledger_transaction",
    deferredIn: "InMemoryMoneyRepository.deferLedgerAgreement",
  },
  ledger_transaction_provider_payment_agrees: {
    kind: "deferred",
    table: "ledger_transaction",
    deferredIn: "InMemoryMoneyRepository.deferProviderAgreement",
  },
  payment_authorization_agrees_with_ledger: {
    kind: "deferred",
    table: "payment_authorization",
    deferredIn: "InMemoryMoneyRepository.deferLedgerAgreement",
  },
  subscription_period_money_agrees: {
    kind: "deferred",
    table: "subscription_period",
    deferredIn: "InMemorySubscriptionRepository.deferMoneyAgreement",
  },
  account_link_transition: { kind: "immediate", table: "account_link" },
  account_link_review_transition: { kind: "immediate", table: "account_link_review_case" },
  account_link_review_no_delete: {
    kind: "exempt",
    table: "account_link_review_case",
    why: "the identity port has no operation that deletes a review case; cases are closed by transition, and the port has no deleteReviewCase to refuse",
  },
  account_link_no_delete: {
    kind: "exempt",
    table: "account_link",
    why: "the identity port has no operation that deletes an account link; unlinking is an update to status 'unlinked', which account_link_transition judges",
  },
  audit_entry_no_mutation: {
    kind: "exempt",
    table: "audit_entry",
    why: "the audit port is `record` and two reads: there is no update and no delete to refuse, and adding one would be a port change that this exemption would fail",
  },
  ledger_entry_no_mutation: {
    kind: "exempt",
    table: "ledger_entry",
    why: "entries are written only as part of the transaction that holds them, and the port has no operation that touches an entry afterwards",
  },
  usage_record_append_only: {
    kind: "exempt",
    table: "usage_record",
    why: "the subscription port has no updateUsage and no deleteUsage at all — the strongest form of append-only, since the operation cannot be expressed; a repeated insert is refused by the primary key, which is the uniqueness family's rule and not this trigger's",
  },
  finance_journal_chain: { kind: "immediate", table: "finance_journal" },
  finance_journal_reversal_target: { kind: "immediate", table: "finance_journal" },
  finance_journal_line_agrees: { kind: "immediate", table: "finance_journal_line" },
  finance_journal_balanced: {
    kind: "deferred",
    table: "finance_journal",
    deferredIn: "InMemoryBooksRepository.insertJournal, via deferBalance",
  },
  finance_journal_line_balanced: {
    kind: "deferred",
    table: "finance_journal_line",
    deferredIn: "InMemoryBooksRepository.insertJournal, via deferBalance",
  },
  finance_journal_reversal_mirrors: {
    kind: "deferred",
    table: "finance_journal",
    deferredIn: "InMemoryBooksRepository.insertJournal, via deferMirror",
  },
  finance_account_no_mutation: {
    kind: "exempt",
    table: "finance_account",
    why: "the books port has no operation that updates or deletes an account; an account is opened once and never changes",
  },
  finance_journal_no_mutation: {
    kind: "exempt",
    table: "finance_journal",
    why: "the books port has no operation that updates or deletes a journal; a correction is a reversal journal, which is an insert",
  },
  finance_document_agrees: { kind: "immediate", table: "finance_document" },
  finance_provider_event_agrees: { kind: "immediate", table: "finance_provider_event" },
  finance_document_no_mutation: {
    kind: "exempt",
    table: "finance_document",
    why: "the books port has no operation that updates or deletes a document; a later fact (a refund, a resolution) is a new document that names the earlier one",
  },
  finance_provider_event_no_mutation: {
    kind: "exempt",
    table: "finance_provider_event",
    why: "the books port has no operation that updates or deletes a provider event; a redelivery is recognised by the unique key and recorded nowhere else",
  },
  finance_journal_line_no_mutation: {
    kind: "exempt",
    table: "finance_journal_line",
    why: "lines are written only by insertJournal together with their journal, and the port has no operation that touches a line afterwards",
  },
  audit_entry_no_truncate: {
    kind: "exempt",
    table: "audit_entry",
    why: TRUNCATE_EXEMPTION,
  },
  ledger_entry_no_truncate: {
    kind: "exempt",
    table: "ledger_entry",
    why: TRUNCATE_EXEMPTION,
  },
  finance_account_no_truncate: {
    kind: "exempt",
    table: "finance_account",
    why: TRUNCATE_EXEMPTION,
  },
  finance_journal_no_truncate: {
    kind: "exempt",
    table: "finance_journal",
    why: TRUNCATE_EXEMPTION,
  },
  finance_journal_line_no_truncate: {
    kind: "exempt",
    table: "finance_journal_line",
    why: TRUNCATE_EXEMPTION,
  },
  finance_document_no_truncate: {
    kind: "exempt",
    table: "finance_document",
    why: TRUNCATE_EXEMPTION,
  },
  finance_provider_event_no_truncate: {
    kind: "exempt",
    table: "finance_provider_event",
    why: TRUNCATE_EXEMPTION,
  },
  plan_grant_no_truncate: {
    kind: "exempt",
    table: "plan_grant",
    why: TRUNCATE_EXEMPTION,
  },
  reputation_signal_no_truncate: {
    kind: "exempt",
    table: "reputation_signal",
    why: TRUNCATE_EXEMPTION,
  },
  usage_record_no_truncate: {
    kind: "exempt",
    table: "usage_record",
    why: TRUNCATE_EXEMPTION,
  },
  account_link_no_truncate: {
    kind: "exempt",
    table: "account_link",
    why: TRUNCATE_EXEMPTION,
  },
  account_link_review_case_no_truncate: {
    kind: "exempt",
    table: "account_link_review_case",
    why: TRUNCATE_EXEMPTION,
  },
};

/** Every trigger name the reference backend claims to account for. */
export function inventoriedTriggers(): readonly string[] {
  return Object.keys(TRIGGER_INVENTORY).sort();
}

/**
 * Immediate rules whose reads no store registered with this bundle.
 *
 * Each one is a trigger this bundle cannot evaluate. Asserted empty for
 * `memoryPersistence` by the parity suite, which is what keeps the fail-open
 * case confined to stores deliberately built in isolation.
 */
export function unresolvedReads(keys: ReferenceKeys): readonly string[] {
  const missing = new Set<string>();
  for (const rules of Object.values(TRANSITION_RULES)) {
    for (const rule of rules) {
      for (const table of rule.reads) {
        if (!keys.knows(table)) missing.add(`${rule.trigger} reads ${table}`);
      }
    }
  }
  return [...missing].sort();
}

/**
 * Refuses a transition the schema's triggers refuse.
 *
 * Called from `putRow` with the row already in hand and the previous row read
 * from the same map, so a store gets trigger parity by writing through the one
 * path — the property that made the check and foreign-key families hold for
 * every table rather than for the ones someone remembered.
 */
export function assertTransition(
  table: string,
  previous: Row | undefined,
  next: Row,
  keys: ReferenceKeys | undefined,
): void {
  const rules = TRANSITION_RULES[table];
  if (!rules) return;
  const op: TransitionOp = previous === undefined ? "insert" : "update";
  const parent: ParentReader = (parentTable, key) => keys?.row(parentTable, key);
  for (const rule of rules) {
    if (!rule.on.includes(op)) continue;
    // See the header: a rule that cannot read what it judges says nothing,
    // rather than judging an absent row as if it were an empty one.
    if (rule.reads.some((read) => !keys?.knows(read))) continue;
    const refusal = rule.refusal(op, next, previous, parent);
    if (refusal !== undefined) throw new Error(refusal);
  }
}
