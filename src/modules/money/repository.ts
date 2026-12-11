import type { ReferenceKeys } from "../../platform/persistence/reference-keys.js";
import {
  journalMapWrite,
  journalOf,
  type TransactionScope,
} from "../../platform/persistence/transaction.js";
import { assertBalanced, providerPaymentProblem } from "./domain.js";
import type { LedgerTransaction, PaymentAuthorization, Wallet } from "./domain.js";
import { assertColumns } from "../../platform/persistence/column-shapes.js";
import { assertRow, putRow, type Row } from "../../platform/persistence/row-rules.js";
import { orderedBy } from "../../platform/persistence/list-order.js";

/** Kinds that carry no `authorization_id` (ledger_transaction_authorization_presence). */
const HOLDLESS_KINDS: readonly LedgerTransaction["kind"][] = ["credit", "provider_capture", "provider_refund"];
/** Kinds that carry a `provider_payment_id` (ledger_transaction_provider_payment_presence). */
const PROVIDER_KINDS: readonly LedgerTransaction["kind"][] = ["provider_capture", "provider_refund"];

export interface MoneyRepository {
  insertWallet(wallet: Wallet, scope: TransactionScope): Promise<void>;
  getWallet(walletId: string): Promise<Wallet | undefined>;
  findWallet(ownerType: Wallet["owner_type"], ownerId: string, currency: string): Promise<Wallet | undefined>;
  insertAuthorization(authorization: PaymentAuthorization, scope: TransactionScope): Promise<void>;
  getAuthorization(authorizationId: string): Promise<PaymentAuthorization | undefined>;
  findAuthorizationByReference(reference: string): Promise<PaymentAuthorization | undefined>;
  listAuthorizations(walletId: string): Promise<readonly PaymentAuthorization[]>;
  allAuthorizations(): Promise<readonly PaymentAuthorization[]>;
  /**
   * Count of wallets by status and authorizations by status, platform-wide.
   * Read-only and `select count(*)`-shaped, for the depth sampler.
   */
  countWalletsByStatus(): Promise<Record<string, number>>;
  countAuthorizationsByStatus(): Promise<Record<string, number>>;
  /**
   * Age in seconds of the oldest wallet and authorization in each status,
   * measured from `created_at`. Zero for statuses with no rows.
   * Read-only, for the depth sampler.
   */
  oldestWalletAgeByStatus(now: Date): Promise<Record<string, number>>;
  oldestAuthorizationAgeByStatus(now: Date): Promise<Record<string, number>>;
  updateAuthorization(authorization: PaymentAuthorization, scope: TransactionScope): Promise<void>;
  insertTransaction(transaction: LedgerTransaction, scope: TransactionScope): Promise<void>;
  findTransactionByReference(reference: string): Promise<LedgerTransaction | undefined>;
  /** Every movement of one provider payment, its capture first (migration 0024). */
  providerTransactions(providerPaymentId: string): Promise<readonly LedgerTransaction[]>;
  transactions(): Promise<readonly LedgerTransaction[]>;
}

/**
 * The reference money store.
 *
 * It enforces the uniqueness the schema declares, not just primary keys. That
 * is the whole reason this class re-states constraints that look redundant:
 * without them a `Map` lets two concurrent captures both insert a
 * `capture:<authorization_id>` ledger transaction and the money moves twice,
 * while Postgres refuses the second on `ledger_transaction_business_reference_key`
 * and rolls it back. A backend that is more permissive than production is a
 * backend that certifies bugs (B-12).
 */
export class InMemoryMoneyRepository implements MoneyRepository {
  private wallets = new Map<string, Wallet>();
  private authorizations = new Map<string, PaymentAuthorization>();
  private ledger = new Map<string, LedgerTransaction>();

  constructor(keys?: ReferenceKeys) {
    keys?.attach("wallet", this.wallets);
    keys?.attach("payment_authorization", this.authorizations);
    keys?.attach("ledger_transaction", this.ledger);
  }

  /**
   * The uniqueness checks below are deliberately synchronous.
   *
   * An `await` between reading and writing is enough to lose the race even in
   * a single-threaded runtime: two `capture` calls both suspend on the lookup,
   * both find nothing, and both then write. That is exactly how the first
   * version of this guard failed. Here "atomic" means no `await` between the
   * check and the `set`, so these helpers scan the maps directly instead of
   * calling the async finders.
   */
  private ledgerReferenceClash(transaction: LedgerTransaction): boolean {
    for (const existing of this.ledger.values()) {
      if (
        existing.business_reference === transaction.business_reference &&
        existing.transaction_id !== transaction.transaction_id
      ) {
        return true;
      }
    }
    return false;
  }

  async insertWallet(wallet: Wallet, _scope?: TransactionScope): Promise<void> {
    // UNIQUE (owner_type, owner_id, currency) — db/migrations/0002.
    let clash: Wallet | undefined;
    for (const existing of this.wallets.values()) {
      if (
        existing.owner_type === wallet.owner_type &&
        existing.owner_id === wallet.owner_id &&
        existing.currency === wallet.currency
      ) {
        clash = existing;
        break;
      }
    }
    if (clash && clash.wallet_id !== wallet.wallet_id) {
      throw new Error(
        "duplicate key value violates unique constraint \"wallet_owner_type_owner_id_currency_key\"",
      );
    }
    journalMapWrite(_scope, this.wallets, wallet.wallet_id);
    putRow("wallet", this.wallets, wallet.wallet_id, wallet);
  }
  async getWallet(walletId: string): Promise<Wallet | undefined> {
    return this.wallets.get(walletId);
  }
  async findWallet(ownerType: Wallet["owner_type"], ownerId: string, currency: string): Promise<Wallet | undefined> {
    return [...this.wallets.values()].find(
      (wallet) => wallet.owner_type === ownerType && wallet.owner_id === ownerId && wallet.currency === currency,
    );
  }
  async insertAuthorization(authorization: PaymentAuthorization, _scope?: TransactionScope): Promise<void> {
    this.assertAuthorizationShape(authorization);
    // payment_authorization.business_reference is UNIQUE.
    let clash: PaymentAuthorization | undefined;
    for (const existing of this.authorizations.values()) {
      if (existing.business_reference === authorization.business_reference) {
        clash = existing;
        break;
      }
    }
    if (clash && clash.authorization_id !== authorization.authorization_id) {
      throw new Error(
        "duplicate key value violates unique constraint \"payment_authorization_business_reference_key\"",
      );
    }
    journalMapWrite(_scope, this.authorizations, authorization.authorization_id);
    putRow("payment_authorization", this.authorizations, authorization.authorization_id, authorization);
  }
  /**
   * The CHECK constraints migration 0009 adds, restated.
   *
   * They look redundant next to the service that already upholds them, and
   * that is the point: they are here to catch the service getting it wrong.
   * A memory backend more permissive than Postgres is a backend that certifies
   * bugs, which is what B-12 was.
   */
  private assertAuthorizationShape(a: PaymentAuthorization): void {
    if (a.captured_minor < 0 || a.captured_minor > a.amount_minor) {
      throw new Error(
        'new row violates check constraint "payment_authorization_capture_ceiling"',
      );
    }
    if (a.refunded_minor < 0 || a.refunded_minor > a.captured_minor) {
      throw new Error(
        'new row violates check constraint "payment_authorization_refund_ceiling"',
      );
    }
    const consistent =
      a.status === "authorized"
        ? a.captured_minor < a.amount_minor
        : a.status === "captured"
          ? a.captured_minor === a.amount_minor
          : a.status === "partially_captured"
            ? a.captured_minor > 0 && a.captured_minor < a.amount_minor
            : a.captured_minor === 0;
    if (!consistent) {
      throw new Error(
        'new row violates check constraint "payment_authorization_status_amounts"',
      );
    }
    if ((a.status === "voided" || a.status === "partially_captured") && !a.void_reason) {
      throw new Error(
        'new row violates check constraint "payment_authorization_void_reason_required"',
      );
    }
  }

  /**
   * The deferred trigger from migration 0009: the aggregate columns on an
   * authorization must equal what the ledger says moved.
   *
   * Deferred for the same reason Postgres defers it — the authorization row
   * and its ledger rows are written in one transaction and either order is
   * legitimate, so checking eagerly would reject a state the transaction was
   * about to make consistent. Outside a transaction there is nothing to defer
   * to, so the check runs immediately, which matches autocommit.
   */
  /**
   * The balance rule, at the commit point Postgres checks it.
   *
   * Keyed by transaction id, so a transaction written and then rolled back
   * inside the same scope is not checked twice, and two transactions in one
   * scope are each checked once.
   */
  private deferBalance(scope: TransactionScope | undefined, transaction: LedgerTransaction): void {
    const check = () => assertBalanced(transaction.entries);
    const journal = journalOf(scope);
    if (journal) journal.defer(`balance:${transaction.transaction_id}`, check);
    else check();
  }

  private deferLedgerAgreement(scope: TransactionScope | undefined, authorizationId: string): void {
    const check = () => this.assertLedgerAgreement(authorizationId);
    const journal = journalOf(scope);
    if (journal) journal.defer(`money:${authorizationId}`, check);
    else check();
  }

  /**
   * `ledger_transaction_provider_payment_agrees`, the deferred trigger from
   * migration 0024: one capture per provider payment, refunds only after it,
   * in its currency and provider, never more than it captured. Deferred like
   * the balance rule because the header and its entries arrive in one
   * transaction and the rule is about both.
   */
  private deferProviderAgreement(scope: TransactionScope | undefined, providerPaymentId: string): void {
    const check = () => {
      const problem = providerPaymentProblem(
        [...this.ledger.values()].filter((item) => item.provider_payment_id === providerPaymentId),
      );
      if (problem) throw new Error(`provider payment ${providerPaymentId}: ${problem}`);
    };
    const journal = journalOf(scope);
    if (journal) journal.defer(`provider:${providerPaymentId}`, check);
    else check();
  }

  private assertLedgerAgreement(authorizationId: string): void {
    const authorization = this.authorizations.get(authorizationId);
    if (!authorization) return;
    let captured = 0;
    let refunded = 0;
    for (const transaction of this.ledger.values()) {
      if (transaction.authorization_id !== authorizationId) continue;
      for (const entry of transaction.entries) {
        if (entry.account_reference !== "clearing:captured") continue;
        // A capture posts +amount there, a refund posts -amount. Summed per
        // kind rather than netted, so two errors of equal size cannot cancel
        // out and hide each other.
        if (transaction.kind === "capture") captured += entry.amount_minor;
        if (transaction.kind === "refund") refunded -= entry.amount_minor;
      }
    }
    if (authorization.captured_minor !== captured) {
      throw new Error(
        `authorization ${authorizationId} claims ${authorization.captured_minor} captured but the ledger holds ${captured}`,
      );
    }
    if (authorization.refunded_minor !== refunded) {
      throw new Error(
        `authorization ${authorizationId} claims ${authorization.refunded_minor} refunded but the ledger holds ${refunded}`,
      );
    }
  }

  async getAuthorization(authorizationId: string): Promise<PaymentAuthorization | undefined> {
    return this.authorizations.get(authorizationId);
  }

  /**
   * A synchronous read of a hold, for another reference store's deferred check.
   *
   * It exists because `MemoryJournal.verify` is synchronous — it has to be, so
   * that a deferred check runs at the commit point with no `await` in which
   * state could move — and migration 0010 gives Postgres a deferred trigger
   * comparing a subscription period against the hold that settled it. Without
   * a synchronous accessor the memory backend could not express that check at
   * all, and the standing rule is that a difference between the two backends
   * is either unified or documented and tested, never left to the tests to
   * paper over. This unifies it.
   *
   * Deliberately narrow: it returns what the check needs and no way to write.
   */
  authorizationSnapshot(
    authorizationId: string,
  ): { captured_minor: number; currency: string } | undefined {
    const authorization = this.authorizations.get(authorizationId);
    if (!authorization) return undefined;
    return { captured_minor: authorization.captured_minor, currency: authorization.currency };
  }
  async findAuthorizationByReference(reference: string): Promise<PaymentAuthorization | undefined> {
    return [...this.authorizations.values()].find((item) => item.business_reference === reference);
  }
  async listAuthorizations(walletId: string): Promise<readonly PaymentAuthorization[]> {
    // Same keys as the SQL (milestone 22). Insertion order agreed with
    // `created_at` only as long as nothing inserted a row out of order.
    return orderedBy(
      [...this.authorizations.values()].filter((item) => item.wallet_id === walletId),
      (item) => item.created_at,
      (item) => item.authorization_id,
    );
  }
  async allAuthorizations(): Promise<readonly PaymentAuthorization[]> {
    return orderedBy(
      this.authorizations.values(),
      (item) => item.created_at,
      (item) => item.authorization_id,
    );
  }
  async countWalletsByStatus(): Promise<Record<string, number>> {
    const counts: Record<string, number> = {};
    for (const wallet of this.wallets.values()) {
      counts[wallet.status] = (counts[wallet.status] ?? 0) + 1;
    }
    return counts;
  }
  async countAuthorizationsByStatus(): Promise<Record<string, number>> {
    const counts: Record<string, number> = {};
    for (const auth of this.authorizations.values()) {
      counts[auth.status] = (counts[auth.status] ?? 0) + 1;
    }
    return counts;
  }
  async oldestWalletAgeByStatus(now: Date): Promise<Record<string, number>> {
    const oldest: Record<string, number> = {};
    const nowMs = now.getTime();
    for (const wallet of this.wallets.values()) {
      const age = Math.floor((nowMs - Date.parse(wallet.created_at)) / 1000);
      if (oldest[wallet.status] === undefined || age < oldest[wallet.status]!) {
        oldest[wallet.status] = age;
      }
    }
    return oldest;
  }
  async oldestAuthorizationAgeByStatus(now: Date): Promise<Record<string, number>> {
    const oldest: Record<string, number> = {};
    const nowMs = now.getTime();
    for (const auth of this.authorizations.values()) {
      const age = Math.floor((nowMs - Date.parse(auth.created_at)) / 1000);
      if (oldest[auth.status] === undefined || age < oldest[auth.status]!) {
        oldest[auth.status] = age;
      }
    }
    return oldest;
  }
  async updateAuthorization(authorization: PaymentAuthorization, _scope?: TransactionScope): Promise<void> {
    this.assertAuthorizationShape(authorization);
    journalMapWrite(_scope, this.authorizations, authorization.authorization_id);
    putRow("payment_authorization", this.authorizations, authorization.authorization_id, authorization);
    this.deferLedgerAgreement(_scope, authorization.authorization_id);
  }
  async insertTransaction(transaction: LedgerTransaction, _scope?: TransactionScope): Promise<void> {
    // ledger_transaction.business_reference is UNIQUE. This is the constraint
    // that makes a capture exactly-once under concurrency: the reference is
    // `capture:<authorization_id>`, so only one can ever exist, whatever two
    // racing callers each read beforehand.
    if (this.ledgerReferenceClash(transaction)) {
      throw new Error(
        "duplicate key value violates unique constraint \"ledger_transaction_business_reference_key\"",
      );
    }
    // ledger_transaction_authorization_presence — migration 0009, widened by
    // 0024: provider movements have no hold either.
    if (HOLDLESS_KINDS.includes(transaction.kind) !== (transaction.authorization_id === null)) {
      throw new Error(
        'new row for relation "ledger_transaction" violates check constraint "ledger_transaction_authorization_presence"',
      );
    }
    // ledger_transaction_provider_payment_presence — migration 0024.
    if (PROVIDER_KINDS.includes(transaction.kind) !== (transaction.provider_payment_id !== null)) {
      throw new Error(
        'new row for relation "ledger_transaction" violates check constraint "ledger_transaction_provider_payment_presence"',
      );
    }
    // The entries are rows of their own table, with their own rules; a
    // transaction that balances out of forbidden entries is still forbidden.
    for (const entry of transaction.entries) {
      // `ledger_entry` is the other ruled table whose rows never pass through
      // `putRow`: entries are nested inside their transaction, not keyed rows
      // of their own map. Columns first, then the rules, matching Postgres.
      assertColumns("ledger_entry", entry as unknown as Row);
      assertRow("ledger_entry", entry as unknown as Row);
    }
    journalMapWrite(_scope, this.ledger, transaction.transaction_id);
    putRow("ledger_transaction", this.ledger, transaction.transaction_id, transaction);
    // `ledger_transaction_balance`, the deferred constraint trigger from
    // migration 0009. The trigger-parity cycle found this store did not enforce
    // it at all: `assertBalanced` was called by `MoneyService` alone, so a
    // caller reaching the store directly could post entries summing to -1 and
    // the reference backend accepted money appearing from nowhere that Postgres
    // refuses at commit. Deferred through the journal for the same reason the
    // agreement checks are: the refusal belongs to the commit.
    this.deferBalance(_scope, transaction);
    if (transaction.authorization_id) {
      this.deferLedgerAgreement(_scope, transaction.authorization_id);
    }
    if (transaction.provider_payment_id) {
      this.deferProviderAgreement(_scope, transaction.provider_payment_id);
    }
  }
  async providerTransactions(providerPaymentId: string): Promise<readonly LedgerTransaction[]> {
    return orderedBy(
      [...this.ledger.values()].filter((item) => item.provider_payment_id === providerPaymentId),
      (item) => item.occurred_at,
      (item) => item.transaction_id,
    );
  }
  async findTransactionByReference(reference: string): Promise<LedgerTransaction | undefined> {
    return [...this.ledger.values()].find((item) => item.business_reference === reference);
  }
  async transactions(): Promise<readonly LedgerTransaction[]> {
    return orderedBy(
      this.ledger.values(),
      (item) => item.occurred_at,
      (item) => item.transaction_id,
    );
  }
}