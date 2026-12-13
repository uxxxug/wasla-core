/**
 * Journal templates (ADR 0029 §3–§5): the balanced lines each money event
 * posts into one book, by *role*, before the roles are bound to accounts.
 *
 * A template never decides an amount — the charge engine did that — it only
 * says which side of which account each amount goes, and every template
 * returns lines that sum to zero by construction (and is checked). Zero lines
 * are dropped: the books refuse a line that moves nothing.
 *
 * Roles, and the ADR 0029 §5 account kind each is normally bound to:
 *
 * | role         | kind                                   | meaning                                   |
 * |--------------|----------------------------------------|-------------------------------------------|
 * | `clearing`   | `clearing`                             | money held by the payment provider        |
 * | `collected`  | `collected`                            | money settled to the book's bank account  |
 * | `payee`   | `payable` / `provider_payable` / `subscription_revenue` | what the seller is owed, or the platform's own revenue for a subscription |
 * | `commission` | `commission`                           | the platform's commission                 |
 * | `fees`       | `fees`                                 | fee revenue (debited for provider costs)  |
 * | `tax`        | `tax`                                  | tax collected, owed to the authority      |
 * | `discounts`  | `discounts`                            | platform-funded discounts (an expense)    |
 * | `refunds`    | `refunds`                              | refunds owed to a customer, not yet paid  |
 * | `disputes`   | `disputes`                             | money withheld by a chargeback            |
 *
 * Signs follow the books: positive debits, negative credits.
 */
import type { ChargeBreakdown } from "./charges.js";
import { allocate, divideRounded } from "./rounding.js";
import type { PostingLine } from "./service.js";

export const POSTING_ROLES = [
  "clearing",
  "collected",
  "payee",
  "commission",
  "fees",
  "tax",
  "discounts",
  "refunds",
  "disputes",
] as const;
export type PostingRole = (typeof POSTING_ROLES)[number];

export interface RoleLine {
  readonly role: PostingRole;
  readonly amount_minor: bigint;
}

export class PostingTemplateError extends Error {
  constructor(
    readonly code: "invalid_amount" | "exceeds_remaining" | "unbound_role" | "nothing_to_post",
    message: string,
  ) {
    super(message);
    this.name = "PostingTemplateError";
  }
}

function refuse(code: PostingTemplateError["code"], message: string): never {
  throw new PostingTemplateError(code, message);
}

function positive(value: bigint, what: string): void {
  if (typeof value !== "bigint" || value <= 0n) refuse("invalid_amount", `${what} must be a positive bigint (${String(value)})`);
}

/** Drops zero lines, merges repeats of a role, keeps the first-seen order, and proves the balance. */
export function settle(lines: readonly RoleLine[]): RoleLine[] {
  const merged = new Map<PostingRole, bigint>();
  for (const line of lines) merged.set(line.role, (merged.get(line.role) ?? 0n) + line.amount_minor);
  const out = [...merged.entries()].filter(([, amount]) => amount !== 0n).map(([role, amount_minor]) => ({ role, amount_minor }));
  const total = out.reduce((sum, line) => sum + line.amount_minor, 0n);
  if (total !== 0n) throw new Error(`posting template is unbalanced by ${total}`);
  if (out.length < 2) refuse("nothing_to_post", "the template moves no money");
  return out;
}

/**
 * A captured sale: the provider holds the customer's money (`clearing`), and
 * it is owed onward to the payee, the platform and the tax authority. A
 * platform-funded discount is the platform paying part of the price.
 */
export function captureLines(b: ChargeBreakdown): RoleLine[] {
  return settle([
    { role: "clearing", amount_minor: b.customer_total_minor },
    { role: "discounts", amount_minor: b.platform_discount_minor },
    { role: "payee", amount_minor: -b.payee_net_minor },
    { role: "commission", amount_minor: -b.commission_minor },
    { role: "fees", amount_minor: -b.fee_minor },
    { role: "tax", amount_minor: -b.tax_minor },
  ]);
}

/**
 * Takes `amount` back out of `source` and unwinds the other lines of
 * `remaining` in proportion — a partial refund (source `clearing`, or
 * `refunds` when it will be paid later) or a lost dispute (source `disputes`).
 *
 * `remaining` is what is still standing of the original capture after every
 * earlier refund (the sum of the capture's lines and of those refunds' lines,
 * by role). Allocating against what remains, never against the original, is
 * what makes a series of partial refunds land exactly on the full amount: no
 * rounding unit is refunded twice, and nothing is left over.
 *
 * The split is largest-remainder (`allocate`), so the parts are exact and
 * deterministic. Who bears a refund (does commission come back?) is a
 * commercial rule; proportional is the neutral reading, and it is what this
 * template does until the owner decides otherwise.
 */
export function unwindLines(
  remaining: readonly RoleLine[],
  amount: bigint,
  source: PostingRole = "clearing",
  holder: PostingRole = "clearing",
): RoleLine[] {
  positive(amount, "the amount to unwind");
  const held = remaining.find((line) => line.role === holder);
  const heldMinor = held?.amount_minor ?? 0n;
  if (heldMinor <= 0n) refuse("exceeds_remaining", `nothing is left in ${holder} to unwind`);
  if (amount > heldMinor) refuse("exceeds_remaining", `cannot unwind ${amount}; only ${heldMinor} remains`);
  const others = remaining.filter((line) => line.role !== holder && line.amount_minor !== 0n);
  const debits = others.filter((line) => line.amount_minor > 0n);
  const credits = others.filter((line) => line.amount_minor < 0n);
  const debitTotal = debits.reduce((sum, line) => sum + line.amount_minor, 0n);
  // The debit share (a platform discount) unwinds in the same proportion,
  // rounded half-even; the credit share is then whatever keeps the balance.
  const debitShare = amount === heldMinor ? debitTotal : divideRounded(debitTotal * amount, heldMinor, "half_even");
  const creditShare = amount + debitShare;
  const lines: RoleLine[] = [{ role: source, amount_minor: -amount }];
  if (debits.length > 0 && debitShare > 0n) {
    const parts = allocate(debitShare, debits.map((line) => line.amount_minor));
    debits.forEach((line, index) => lines.push({ role: line.role, amount_minor: -parts[index]! }));
  }
  if (credits.length > 0) {
    const parts = allocate(creditShare, credits.map((line) => -line.amount_minor));
    credits.forEach((line, index) => lines.push({ role: line.role, amount_minor: parts[index]! }));
  }
  return settle(lines);
}

/** Adds journals' role lines together: what a capture and its refunds leave standing. */
export function standing(...journals: readonly (readonly RoleLine[])[]): RoleLine[] {
  const sums = new Map<PostingRole, bigint>();
  for (const lines of journals) for (const line of lines) sums.set(line.role, (sums.get(line.role) ?? 0n) + line.amount_minor);
  return [...sums.entries()].map(([role, amount_minor]) => ({ role, amount_minor }));
}

/** A chargeback opens: the provider withholds `amount` from clearing. */
export function disputeOpenedLines(amount: bigint): RoleLine[] {
  positive(amount, "the disputed amount");
  return settle([
    { role: "disputes", amount_minor: amount },
    { role: "clearing", amount_minor: -amount },
  ]);
}

/** The provider settles `gross` into the bank, keeping `providerFee` (a cost against fee revenue). */
export function settlementLines(gross: bigint, providerFee: bigint): RoleLine[] {
  positive(gross, "the settled gross");
  if (typeof providerFee !== "bigint" || providerFee < 0n || providerFee > gross) {
    refuse("invalid_amount", `a provider fee must be between 0 and the gross (${String(providerFee)})`);
  }
  return settle([
    { role: "collected", amount_minor: gross - providerFee },
    { role: "fees", amount_minor: providerFee },
    { role: "clearing", amount_minor: -gross },
  ]);
}

/** The book pays a payee (or provider) `amount` it owes, out of the bank. */
export function payoutLines(amount: bigint): RoleLine[] {
  positive(amount, "the payout");
  return settle([
    { role: "payee", amount_minor: amount },
    { role: "collected", amount_minor: -amount },
  ]);
}

/** Binds roles to account ids; two roles bound to one account are summed into one line. */
export function bindAccounts(lines: readonly RoleLine[], accounts: Partial<Record<PostingRole, string>>): PostingLine[] {
  const byAccount = new Map<string, bigint>();
  for (const line of lines) {
    const account = accounts[line.role];
    if (typeof account !== "string" || account === "") refuse("unbound_role", `no account is bound to role ${line.role}`);
    byAccount.set(account, (byAccount.get(account) ?? 0n) + line.amount_minor);
  }
  const out = [...byAccount.entries()]
    .filter(([, amount]) => amount !== 0n)
    .map(([account_id, amount_minor]) => ({ account_id, amount_minor }));
  if (out.length < 2) refuse("nothing_to_post", "the bound lines move no money between accounts");
  return out;
}
