import type { Clock } from "../../platform/clock.js";
import type { AuditLog } from "../../platform/audit/audit.js";
import type { EventEnvelope } from "../../platform/eventing/envelope.js";
import { invalid, notFound } from "../../platform/errors.js";
import { assertId } from "../../platform/ids.js";
import {
  NO_WORKER_METRICS,
  type WorkerMetrics,
} from "../../platform/observability/worker-metrics.js";
import { NO_SCOPE, type TransactionScope } from "../../platform/persistence/transaction.js";
import {
  carriesTenantScope,
  isReceivableChannel,
  notificationView,
  organizationScope,
  renderMessage,
  type Notification,
  type NotificationChannelType,
  type NotificationMessage,
  type NotificationRecipient,
  type NotificationStatus,
  type NotificationView,
} from "./domain.js";
import type { ChannelDirectory, NotificationChannel } from "./ports.js";
import { renderRequestedNotification } from "./domain.js";
import type { CanonicalEvent, NotificationRequestedPayload } from "../../platform/eventing/normalize.js";
import type { TransactionBoundary } from "../../platform/persistence/transaction.js";
import type { OutboxStore } from "../../platform/eventing/outbox.js";
import { makeEvent } from "../../platform/eventing/envelope.js";
import type { ClaimedNotification, NotificationStore } from "./repository.js";

// ───────────────────────────── recipient configuration ─────────────────────────────

export interface RegisterRecipientInput {
  /** null registers a platform-wide recipient: every tenant's events. */
  organization_id: string | null;
  event_type: string;
  identity_id: string;
  channel: string;
  correlation_id: string;
}

/**
 * Who is notified about what.
 *
 * Configuration rather than code, so that "operations is told about failed
 * fulfillments on Telegram" can change without a deploy and without an address
 * ever appearing in the repository.
 */
export class NotificationRecipientRegistry {
  constructor(
    private readonly store: NotificationStore,
    private readonly directory: ChannelDirectory,
    private readonly audit: AuditLog,
    private readonly clock: Clock,
    private readonly newId: () => string,
  ) {}

  async register(input: RegisterRecipientInput): Promise<NotificationRecipient> {
    if (!input.event_type.startsWith("core.")) {
      // Same rule as `SubscriptionRegistry`: CORE may only be asked to relay
      // what CORE produced. A recipient for `move.*` would turn configuration
      // into a way of reading another system's inbound traffic.
      throw invalid("only core.* events can be notified on");
    }
    if (!isReceivableChannel(input.channel)) {
      throw invalid("channel must be one of telegram, email, phone");
    }
    assertId("identity_id", input.identity_id);
    if (input.organization_id !== null) {
      assertId("organization_id", input.organization_id);
      // Refused at configuration time rather than at fan-out time. A tenant
      // scope on an event that does not name its tenant is a recipient that
      // matches nothing, for ever, with no error anywhere — the failure mode
      // that gets discovered by a customer, not by an operator. See
      // TENANT_SCOPED_EVENT_TYPES and blocker B-23.
      if (!carriesTenantScope(input.event_type)) {
        throw invalid(
          `${input.event_type} does not carry an organization, so it cannot be scoped to one; ` +
            `register a platform-wide recipient (organization_id: null) instead`,
        );
      }
    }

    // Refused rather than stored: a recipient CORE has no verified way to reach
    // would look configured, produce a `failed` notification for every matching
    // event, and be discovered only when somebody asks why nobody was told. An
    // unverified link is also not somewhere CORE may send anything — nobody has
    // checked that the address belongs to that identity.
    const address = await this.directory.verifiedAddress(input.identity_id, input.channel);
    if (!address) {
      throw invalid(`identity has no verified ${input.channel} link`);
    }

    const existing = await this.store.findRecipient(
      input.organization_id,
      input.event_type,
      input.identity_id,
      input.channel,
    );
    if (existing) {
      // Idempotent in the only safe sense: the same registration returns the
      // same recipient. Reactivating a deactivated one here would silently undo
      // somebody's decision to stop notifying this person.
      return existing;
    }

    const recipient: NotificationRecipient = {
      recipient_id: this.newId(),
      organization_id: input.organization_id,
      event_type: input.event_type,
      identity_id: input.identity_id,
      channel: input.channel,
      active: true,
      created_at: this.clock.now().toISOString(),
    };
    await this.store.insertRecipient(recipient);
    await this.audit.record({
      actor_type: "system",
      actor_id: null,
      action: "notification.recipient.registered",
      entity_type: "notification_recipient",
      entity_id: recipient.recipient_id,
      correlation_id: input.correlation_id,
      // No address. The audit trail records that a channel was configured for
      // an identity, which is the decision; the address itself is personal data
      // that belongs on the link and nowhere else.
      metadata: {
        organization_id: recipient.organization_id,
        event_type: recipient.event_type,
        identity_id: recipient.identity_id,
        channel: recipient.channel,
      },
    });
    return recipient;
  }

  async list(organizationId?: string | null): Promise<NotificationRecipient[]> {
    return await this.store.listRecipients(organizationId);
  }

  async setActive(recipientId: string, active: boolean, correlationId: string): Promise<NotificationRecipient> {
    const existing = await this.store.getRecipient(recipientId);
    if (!existing) throw notFound("notification recipient not found");
    await this.store.setRecipientActive(recipientId, active);
    await this.audit.record({
      actor_type: "system",
      actor_id: null,
      action: active ? "notification.recipient.activated" : "notification.recipient.deactivated",
      entity_type: "notification_recipient",
      entity_id: recipientId,
      correlation_id: correlationId,
      metadata: { event_type: existing.event_type, channel: existing.channel },
    });
    return { ...existing, active };
  }
}

// ───────────────────────────── fan-out ─────────────────────────────

export interface NotificationFanOutResult {
  queued: number;
  already_queued: number;
  unroutable: number;
}

/**
 * Turns one published event into one notification per configured recipient.
 *
 * Runs on the caller's scope, so queueing the notifications and marking the
 * outbox row published commit together. This is the point the whole module
 * hangs on:
 *
 *  - No notification can exist for state that rolled back, because the rows are
 *    written in the transaction that publishes the event, and that event was
 *    itself written in the transaction that changed the state.
 *  - No committed state can lose its notification, because if the fan-out or
 *    the commit fails the outbox row stays pending and the relay tries again.
 *  - A repeated relay costs nothing: (event_id, recipient_id) is unique, so the
 *    second attempt queues nothing rather than messaging somebody twice.
 *
 * Nothing here talks to a provider. Sending inside this transaction would put a
 * third-party network call on the path of a database commit — the transaction
 * would be held open across a timeout, and a message that was already sent
 * could still be rolled back. The outbox is the commit point; the channel is
 * somebody else's problem, later, in `NotificationDispatcher`.
 */
export class NotificationFanOut {
  constructor(
    private readonly store: NotificationStore,
    private readonly directory: ChannelDirectory,
    private readonly clock: Clock,
    private readonly newId: () => string,
  ) {}

  async queueFor(
    event: EventEnvelope,
    scope: TransactionScope = NO_SCOPE,
  ): Promise<NotificationFanOutResult> {
    const result: NotificationFanOutResult = { queued: 0, already_queued: 0, unroutable: 0 };
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    // Rendered first: most events are not notifiable, and an event nobody is
    // messaged about should not cost a recipient lookup on every relay.
    const rendered = renderMessage(event.event_type, payload);
    if (!rendered) return result;

    const organizationId = organizationScope(payload);
    const recipients = await this.store.recipientsFor(event.event_type, organizationId);
    const now = this.clock.now().toISOString();

    for (const recipient of recipients) {
      const address = await this.directory.verifiedAddress(recipient.identity_id, recipient.channel);
      const unroutable = address === null;
      const queued = await this.store.queue(
        {
          notification_id: this.newId(),
          event_id: event.event_id,
          recipient_id: recipient.recipient_id,
          organization_id: organizationId,
          channel: recipient.channel,
          address,
          template: rendered.template,
          subject: rendered.subject,
          body: rendered.body,
          data: rendered.data,
          // (event, recipient) and nothing else. Stable across attempts,
          // reproducible from the row, and derived from the two facts that
          // define the message rather than from a clock or a counter — either
          // of which would produce a new key on a retry and defeat the point.
          idempotency_key: `${event.event_id}:${recipient.recipient_id}`,
          status: unroutable ? "failed" : "pending",
          attempts: 0,
          last_error: unroutable ? `no verified ${recipient.channel} link for recipient` : null,
          provider_message_id: null,
          claim_token: null,
          claimed_at: null,
          next_attempt_at: now,
          created_at: now,
          accepted_at: null,
          delivered_at: null,
          failed_at: unroutable ? now : null,
        },
        scope,
      );
      if (!queued) result.already_queued += 1;
      else if (unroutable) result.unroutable += 1;
      else result.queued += 1;
    }
    return result;
  }
}

// ───────────────────────────── dispatcher ─────────────────────────────

export interface DispatchResult {
  accepted: number;
  delivered: number;
  retrying: number;
  failed: number;
  /** Rows whose lease expired and were returned to the queue this run. */
  reclaimed: number;
  /** Acknowledgements rejected because the claim had already been taken away. */
  fenced: number;
}

const MAX_ERROR_LENGTH = 500;
const SECRETISH = /(?:authorization|token|secret|password|api[_-]?key)\s*[=:]\s*\S+/gi;
/** `Authorization: Bearer <token>` has no delimiter after the scheme. */
const BEARER = /bearer\s+\S+/gi;

/**
 * What a channel error is allowed to leave behind.
 *
 * Provider errors routinely quote the request, which means they quote the
 * credential and the recipient's address. `last_error` is read by operators and
 * copied into tickets, so the address is replaced with a marker (it is already
 * on the row, in the column that is supposed to hold it) and anything shaped
 * like a credential is redacted. Truncated because an operator needs the first
 * line, not a provider's stack trace.
 */
export function sanitiseChannelError(reason: string, address: string | null): string {
  let text = reason
    .replace(BEARER, "Bearer [redacted]")
    .replace(SECRETISH, (match) => `${match.split(/[=:]/)[0]}=[redacted]`);
  if (address) text = text.split(address).join("[address]");
  return text.length > MAX_ERROR_LENGTH ? `${text.slice(0, MAX_ERROR_LENGTH)}…` : text;
}

/**
 * Drains due notifications over their channels.
 *
 * A sibling of `OutboxPublisher`, `InboundDispatcher` and `DeliveryWorker`, with
 * one difference that matters: it claims by writing, not by reading. See
 * `NotificationStore` and blocker B-22.
 *
 * The delivery semantics CORE can actually offer, stated rather than implied:
 *
 *  - **At most one attempt in flight.** The claim leases the row and fences its
 *    acknowledgement with a token, so two workers cannot send the same message
 *    concurrently, and a stalled worker cannot report a result after its work
 *    was taken over.
 *  - **At least once overall.** A crash between a provider accepting a message
 *    and CORE recording that fact leaves the row leased; the lease expires, the
 *    row returns to `pending`, and it is sent again. The alternative — record
 *    first, send after — loses messages instead of repeating them, and for a
 *    notification a repeat is an annoyance while a loss is a failure.
 *  - **Effectively once, when the provider cooperates.** Every attempt carries
 *    the same `idempotency_key`. A provider that honours it collapses the
 *    repeat. CORE does not assume any provider does, does not claim
 *    exactly-once, and models the semantics it has instead (docs/notifications.md).
 */
export class NotificationDispatcher {
  private readonly channels = new Map<NotificationChannelType, NotificationChannel>();

  constructor(
    private readonly store: NotificationStore,
    channels: readonly NotificationChannel[],
    private readonly clock: Clock,
    private readonly maxAttempts = 6,
    private readonly baseBackoffMs = 1000,
    /**
     * How long a claim is honoured before another worker may take the row.
     * Must exceed the slowest channel attempt, or a worker still waiting on a
     * provider will have its row reclaimed and the message sent twice.
     */
    private readonly leaseMs = 30_000,
    private readonly metrics: WorkerMetrics = NO_WORKER_METRICS,
  ) {
    for (const channel of channels) this.channels.set(channel.channel, channel);
  }

  async drainOnce(limit = 100): Promise<DispatchResult> {
    const result: DispatchResult = {
      accepted: 0,
      delivered: 0,
      retrying: 0,
      failed: 0,
      reclaimed: 0,
      fenced: 0,
    };
    const now = this.clock.now();
    // Recovery first, so a restart picks up what the previous process abandoned
    // before it starts adding work of its own.
    result.reclaimed = await this.store.reclaimExpired(now, this.maxAttempts, limit);
    const claimed = await this.store.claimDue(now, limit, this.leaseMs);
    // A reclaim is the only place in CORE where an expired lease is directly
    // observable: the row was claimed by some process that never acknowledged
    // it. Counting it here is counting a fact the store established, not a
    // state inferred from a second copy of the truth.
    this.metrics.outcome("reclaimed", result.reclaimed);
    this.metrics.claimed(claimed.length);

    for (const notification of claimed) {
      // Timed per item rather than per drain: a drain of one hundred messages
      // that took ten seconds says nothing about whether one provider is slow.
      const stop = this.metrics.startItem();
      try {
        await this.processClaimed(notification, now, result);
      } finally {
        stop();
      }
    }

    // Outcomes are recorded once, from the assembled result, rather than at each
    // branch inside the switch. The result already is the count of transitions
    // this drain performed, so there is exactly one place to keep correct, and
    // `accepted` and `delivered` both count as completed work here because the
    // difference between them is a provider's promise versus its confirmation —
    // a distinction the notification API exposes and a queue-health metric does
    // not need.
    this.metrics.outcome("completed", result.accepted + result.delivered);
    this.metrics.outcome("retried", result.retrying);
    this.metrics.outcome("failed_permanent", result.failed);
    this.metrics.outcome("fenced", result.fenced);
    return result;
  }

  /**
   * One claimed message: pick the adapter, send, and record the outcome under
   * the fence of the claim token. Extracted from the drain loop so the loop can
   * time each item without the timing having to be repeated at every exit.
   */
  private async processClaimed(
    notification: ClaimedNotification,
    now: Date,
    result: DispatchResult,
  ): Promise<void> {
    const token = notification.claim_token;
    const channel = this.channels.get(notification.channel);
    if (!channel) {
      // Treated as retryable, not permanent: a missing adapter is a
      // deployment state, and the next deploy can fix it. Attempt exhaustion
      // still ends it, so it cannot retry forever.
      await this.retry(notification, token, "channel_adapter_not_configured", null, now, result);
      return;
    }
    if (notification.address === null) {
      // Should be unreachable: a row without an address is created `failed`
      // and never becomes claimable. Handled rather than asserted, because a
      // dispatcher that throws here would stop draining every other message.
      if (await this.store.markFailed(notification.notification_id, token, "no address on notification", now, null)) {
        result.failed += 1;
      } else result.fenced += 1;
      return;
    }

    const message: NotificationMessage = {
      notification_id: notification.notification_id,
      channel: notification.channel,
      address: notification.address,
      template: notification.template,
      subject: notification.subject,
      body: notification.body,
      data: notification.data,
      idempotency_key: notification.idempotency_key,
      // `attempts` was already incremented by the claim, so this is the
      // number of this attempt.
      attempt: notification.attempts,
    };

    let outcome;
    try {
      outcome = await channel.send(message);
    } catch (err) {
      // An adapter that throws has told us nothing about the message. Unknown
      // is not the same as refused, so it is retryable.
      const reason = sanitiseChannelError(
        err instanceof Error ? err.message : String(err),
        notification.address,
      );
      await this.retry(notification, token, `channel_threw: ${reason}`, null, now, result);
      return;
    }

    const providerId = outcome.provider_message_id ?? null;
    switch (outcome.outcome) {
      case "delivered":
        if (await this.store.markDelivered(notification.notification_id, token, providerId, now)) {
          result.delivered += 1;
        } else result.fenced += 1;
        break;
      case "accepted":
        if (await this.store.markAccepted(notification.notification_id, token, providerId, now)) {
          result.accepted += 1;
        } else result.fenced += 1;
        break;
      case "retryable":
        await this.retry(
          notification,
          token,
          sanitiseChannelError(outcome.reason, notification.address),
          outcome.retry_after_ms ?? null,
          now,
          result,
          providerId,
        );
        break;
      case "permanent":
        // Understood and refused. Repeating identical bytes cannot change the
        // answer, so it stops here and stays visible to an operator.
        if (
          await this.store.markFailed(
            notification.notification_id,
            token,
            `permanent: ${sanitiseChannelError(outcome.reason, notification.address)}`,
            now,
            providerId,
          )
        ) {
          result.failed += 1;
        } else result.fenced += 1;
        break;
    }
  }

  /**
   * Schedules the next attempt, or gives up.
   *
   * Exponential from the attempt already spent, unless the provider asked for a
   * specific delay — a `retry_after_ms` is the provider telling us when it will
   * accept traffic again, and ignoring it in favour of our own arithmetic is how
   * a rate limit becomes a longer rate limit.
   */
  private async retry(
    notification: Notification,
    token: string,
    reason: string,
    retryAfterMs: number | null,
    now: Date,
    result: DispatchResult,
    providerId: string | null = null,
  ): Promise<void> {
    if (notification.attempts >= this.maxAttempts) {
      if (
        await this.store.markFailed(
          notification.notification_id,
          token,
          `attempts_exhausted after ${notification.attempts}: ${reason}`,
          now,
          providerId,
        )
      ) {
        result.failed += 1;
      } else result.fenced += 1;
      return;
    }
    const delay = retryAfterMs ?? this.baseBackoffMs * 2 ** (notification.attempts - 1);
    if (
      await this.store.markRetrying(
        notification.notification_id,
        token,
        reason,
        new Date(now.getTime() + delay),
        providerId,
      )
    ) {
      result.retrying += 1;
    } else result.fenced += 1;
  }
}

// ───────────────────────────── reads ─────────────────────────────

/**
 * Operator reads.
 *
 * Separate from the registry because configuration and observation are
 * different jobs with different authorisation, and because a status page asking
 * for counts should not be able to register a recipient by accident.
 */
export class NotificationReadService {
  constructor(private readonly store: NotificationStore) {}

  async list(filter: {
    organization_id?: string | null;
    status?: NotificationStatus;
    limit?: number;
  }): Promise<NotificationView[]> {
    return (await this.store.list(filter)).map(notificationView);
  }

  async get(notificationId: string): Promise<NotificationView> {
    const row = await this.store.get(notificationId);
    if (!row) throw notFound("notification not found");
    return notificationView(row);
  }

  async forEvent(eventId: string): Promise<NotificationView[]> {
    return (await this.store.forEvent(eventId)).map(notificationView);
  }

  /** pending / processing / accepted / delivered / failed, plus derived retrying. */
  async counts(organizationId?: string | null): Promise<Record<string, number>> {
    return await this.store.counts(organizationId);
  }
}


// ─────────────────────── product notification requests ───────────────────────

/**
 * Why a requested notification was not queued. Stable strings: operators grep
 * them, and they are the answer a product's support flow needs.
 */
export type NotificationRequestRefusal =
  | "template_unknown"
  | "channel_unverified"
  | "recipient_not_configured"
  | "recipient_inactive";

export interface NotificationRequestResult {
  outcome: "queued" | "duplicate" | "refused";
  reason: NotificationRequestRefusal | null;
  notification_id: string | null;
}

/** Internal signal: the queue refused a duplicate, so the transaction rolls back. */
class DuplicateRequest extends Error {}

/**
 * Turns a `market.notification.requested`-style event into at most one message.
 *
 * The request is *not* a business fact: a refusal is recorded (audit + result)
 * and the event is still handled, because an order stays confirmed even if the
 * recipient has no verified channel or no preference for this message. What is
 * enforced here is what D-NOTIFICATION-CONTRACT asks for:
 *
 *  1. the template is one CORE owns and its facts are complete (content is
 *     CORE's — the product cannot put arbitrary text on the channel);
 *  2. the recipient is a CORE identity with a verified address on the channel;
 *  3. the recipient has an active preference row for this channel: consent is a
 *     row, not an assumption;
 *  4. the idempotency key is (producer, request) so a redelivery or a retried
 *     submit produces one message, not two.
 */
export class NotificationRequestService {
  constructor(
    private readonly store: NotificationStore,
    private readonly directory: ChannelDirectory,
    private readonly outbox: OutboxStore,
    private readonly audit: AuditLog,
    private readonly boundary: TransactionBoundary,
    private readonly clock: Clock,
    private readonly newId: () => string,
  ) {}

  async request(event: CanonicalEvent<NotificationRequestedPayload>): Promise<NotificationRequestResult> {
    const payload = event.payload;
    const rendered = renderRequestedNotification(payload.template_key, payload.data);
    if (!rendered) return this.record(event, "template_unknown");

    const address = await this.directory.verifiedAddress(payload.recipient_identity_id, payload.channel);
    if (address === null) return this.record(event, "channel_unverified");

    // A tenant-specific preference wins; a platform-wide one is the fallback,
    // so a person can later accept notices from one tenant and not another
    // without a schema change.
    const recipient =
      (await this.store.findRecipient(
        payload.organization_id,
        "core.notification.requested",
        payload.recipient_identity_id,
        payload.channel,
      )) ??
      (await this.store.findRecipient(
        null,
        "core.notification.requested",
        payload.recipient_identity_id,
        payload.channel,
      ));
    if (!recipient) return this.record(event, "recipient_not_configured");
    if (!recipient.active) return this.record(event, "recipient_inactive");

    const now = this.clock.now().toISOString();
    const notificationId = this.newId();
    // A notification is a CORE fact and the table's foreign key says so: every
    // message points at a CORE event. CORE records its own
    // `core.notification.issued` in the same transaction, and the notification
    // references it. The event payload carries no address and no personal data.
    const issued = makeEvent({
      event_type: "core.notification.issued",
      version: 1,
      producer: "wasla-core",
      occurred_at: this.clock.now(),
      correlation_id: event.correlation_id,
      causation_id: event.event_id,
      entity_type: "notification",
      entity_id: notificationId,
      payload: {
        notification_id: notificationId,
        template_key: payload.template_key,
        channel: payload.channel,
      },
    });

    try {
      await this.boundary.run(async (scope) => {
        await this.outbox.append(issued, scope);
        const inserted = await this.store.queue(
          {
            notification_id: notificationId,
            event_id: issued.event_id,
            recipient_id: recipient.recipient_id,
            organization_id: payload.organization_id,
            channel: payload.channel,
            address,
            template: rendered.template,
            subject: rendered.subject,
            body: rendered.body,
            data: rendered.data,
            // The producer's request id is the key: a retried submit with a new
            // envelope event_id must still produce one message. The producer is
            // part of it so two products cannot collide.
            idempotency_key: `${event.producer}:${payload.request_id}`,
            status: "pending",
            attempts: 0,
            last_error: null,
            provider_message_id: null,
            claim_token: null,
            claimed_at: null,
            next_attempt_at: now,
            created_at: now,
            accepted_at: null,
            delivered_at: null,
            failed_at: null,
          },
          scope,
        );
        // A duplicate throws so the outbox row it would have left behind is
        // rolled back with it: no "issued" event for a message never queued.
        if (!inserted) throw new DuplicateRequest();
        await this.audit.record(
          {
            actor_type: "service",
            // `audit_entry.actor_id` is a UUID column; the producer is named in
            // the metadata instead of being smuggled into a key column.
            actor_id: null,
            action: "notification.requested",
            entity_type: "notification",
            entity_id: notificationId,
            correlation_id: event.correlation_id,
            metadata: {
              request_id: payload.request_id,
              template_key: payload.template_key,
              channel: payload.channel,
              source_event_id: event.event_id,
              producer: event.producer,
            },
          },
          scope,
        );
      });
    } catch (error) {
      if (error instanceof DuplicateRequest) {
        return { outcome: "duplicate", reason: null, notification_id: null };
      }
      throw error;
    }

    return { outcome: "queued", reason: null, notification_id: notificationId };
  }

  /** A refusal is an audited fact, not silence. Written outside any transaction. */
  private async record(
    event: CanonicalEvent<NotificationRequestedPayload>,
    reason: NotificationRequestRefusal,
  ): Promise<NotificationRequestResult> {
    await this.audit.record({
      actor_type: "service",
      actor_id: null,
      action: "notification.refused",
      entity_type: "identity",
      entity_id: event.payload.recipient_identity_id,
      correlation_id: event.correlation_id,
      metadata: {
        request_id: event.payload.request_id,
        template_key: event.payload.template_key,
        channel: event.payload.channel,
        reason,
        source_event_id: event.event_id,
        producer: event.producer,
      },
    });
    return { outcome: "refused", reason, notification_id: null };
  }
}
