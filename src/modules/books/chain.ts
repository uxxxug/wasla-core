/**
 * Canonical serialisation and hashing for the books' hash chain.
 *
 * The database guarantees the links (predecessor, sequence, previous_hash);
 * this file defines the digest. It is versioned by its prefix: a change to the
 * serialisation is a new prefix and a migration of verification, never a
 * silent reinterpretation of journals already posted.
 *
 * Canonical means: a fixed field order, `bigint` written as decimal strings,
 * lines ordered by `line_no`, and JSON for escaping — so the same journal
 * hashes the same in every process and on both backends.
 */
import { createHash } from "node:crypto";
import type { FinanceJournal, FinanceJournalLine } from "./domain.js";

export const CHAIN_VERSION = "wasla-core/finance-journal/v1";

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Every journal field except `hash` itself, and every line. */
export function canonicalJournal(
  journal: Omit<FinanceJournal, "hash">,
  lines: readonly FinanceJournalLine[],
): string {
  const ordered = [...lines].sort((a, b) => a.line_no - b.line_no);
  return JSON.stringify([
    CHAIN_VERSION,
    journal.journal_id,
    journal.book,
    journal.currency,
    journal.kind,
    journal.idempotency_key,
    journal.request_sha256,
    journal.source_reference,
    journal.settlement_reference,
    journal.reverses_journal_id,
    journal.reason,
    journal.line_count,
    journal.sequence.toString(),
    journal.previous_journal_id,
    journal.previous_hash,
    journal.posted_at,
    ordered.map((line) => [line.line_no, line.line_id, line.account_id, line.amount_minor.toString()]),
  ]);
}

export function journalHash(
  journal: Omit<FinanceJournal, "hash">,
  lines: readonly FinanceJournalLine[],
): string {
  return sha256Hex(canonicalJournal(journal, lines));
}
