# ADR 0031 — Account-link review cases

**Status:** accepted (owner W3 execution order, 2026-12-12)
**Date:** 2026-12-12
**Deciders:** architecture, identity-access
**Touches:** ADR 0027 (no automatic account merge), ADR 0028 (domain ownership), `core.identity.account_link_review.opened.v1`

## Context

ADR 0027 made CORE refuse to merge accounts: a link attempt that would join two
people, or move an account to another person, answers 409 and changes nothing.
That refusal is correct, and it left the product with nowhere to go. The 409
named the existing link and stopped there. There was no case id to point at, no
owner, no record of why the refusal happened beyond the audit entry, and no way
to have the refusal reviewed, contested, or formally closed. A product that
believed the conflict was a data error could only unlink and retry, which is the
merge ADR 0027 forbids by another route.

The gap is not "the refusal is wrong". It is that a refusal with no review path
is indistinguishable, operationally, from a bug, and support had no artifact to
work from.

## Decision

1. **A conflict opens a case.** Each of the three refusals in
   `account-link.ts` — the account is linked to a different identity, the
   verified channel already links another account in the same product, or the
   verified channel belongs to an inactive identity — opens an
   `account_link_review_case` in the same request that refuses the link. The 409
   carries `review_case_id`.
2. **One live case per product account.** A partial unique index on
   `(system, account_id)` over the live statuses makes a repeated conflict
   idempotent: it resolves to the same case and writes nothing. A race that
   loses the index rolls back and reads the winner, so two concurrent refusals
   never produce two cases.
3. **The case is the record, not a resolution.** A case stores the conflict
   kind, the existing link and identity it collided with, the claimed identity
   (when there was one), and the channel it was attempted on. Those fields are
   immutable; a database trigger refuses any update that changes them.
   Evidence is immutable for the same reason, and the decision — its outcome,
   stated reason, deciding principal and resolution time — is written once, by
   a transition into a resolved state and by nothing else (migration
   `0028_account_link_review_immutability.sql`). Status changes that carry no
   decision may still move only the operational fields.
4. **States and transitions are closed.** `open → in_review →
   awaiting_information → in_review`, `in_review → resolved_upheld |
   resolved_dismissed`, and `resolved_* → reopened → in_review`. The same table
   is enforced in the service and in the `account_link_review_transition`
   trigger; a decision is refused while information is outstanding, and an
   unassigned case cannot be decided.
5. **Reviewers are roles, not a new permission.** `platform_admin` and
   `support_agent` may review. A new `Permission` value would be a breaking
   change for strict consumers of the permission enum, and the existing roles
   already mean "may act on another person's record". A reviewer assigns
   themselves; only a platform admin assigns someone else. Assignment is
   routing, not a grant: the assignee's authority is checked when they act.
6. **Only the assigned reviewer decides.** A decision states `upheld` or
   `dismissed` and a reason, and records who decided and when. A case that is
   already resolved refuses a second, different decision; the same decision
   repeated is the same answer.
7. **Appeal is bounded.** The owning product or a reviewer may reopen a resolved
   case within 72 hours of the decision, with a stated reason. After the window
   the case is closed and an appeal is refused. A reopened case keeps the
   decision it appeals, so the history is not erased by reopening.
8. **Nothing here touches a link.** The module contains no write to
   `account_link`. A decision is a finding; changing a link remains the
   product's explicit, separately audited call to the account-link API. This is
   how automatic merge and automatic unlink are excluded by construction rather
   than by policy.
9. **Each action is audited, once.** Every transition appends an audit entry
   (`account_link_review.opened`, `.assigned`, `.information_requested`,
   `.information_provided`, `.decided`, `.appealed`) with the previous and next
   status. The audit write is in the same transaction as the state change, so a
   lost race leaves neither. Audit entries are append-only.
10. **A product sees only its own case.** The review API answers a case that
    belongs to another product with the same 404 as one that does not exist.
    Ownership is checked before state, so a 409 about the case's status cannot
    confirm that another product's case exists.
11. **Opening is published.** `core.identity.account_link_review.opened.v1` is
    emitted through the outbox in the same transaction that inserts the case.
    The event is an operational signal and carries no channel identifier or
    evidence; the case itself is read through the API, where authorization is
    enforced.

## Consequences

- A product that hits a conflict has a stable case id to quote, and support has
  a queue with an owner, a state and a decision trail.
- Conflict handling is now two writes (case + audit + outbox) on a path that
  used to write nothing. A failure to open the case fails the request: a 409
  without a case would reintroduce the gap, so that is the correct trade.
- The review table grows with conflicts, not with links. A resolved case is kept
  indefinitely as the record of the decision; it does not block a new case for
  the same account, because the live-case index covers only live statuses.
- The 72-hour window is a policy constant in code, not an owner-tunable
  setting. Changing it changes the appeal guarantee, so it is an ADR-level
  decision rather than configuration.

## Alternatives rejected

- **A new `account_link:review` permission.** The permission vocabulary is
  consumed strictly; adding a value breaks consumers that enumerate it. Roles
  already express the authority.
- **Let each product keep its own review queue.** That is a second source of
  truth for one conflict and cannot produce a decision both sides accept.
- **Resolve the conflict by merging or unlinking on a reviewer's decision.**
  ADR 0027 forbids automatic merge, and an unlink is a destructive act the
  product must take knowingly. A decision is a finding; the link change stays an
  explicit product call.
- **Reuse the audit entry as the case.** Audit is append-only history, not
  queryable work state: it cannot hold an assignment, a current status, or an
  appeal window without becoming a mutable record.
