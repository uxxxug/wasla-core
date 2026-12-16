/**
 * The unified payment-provider port (ADR 0029 §7). Tap and Moyasar are two
 * adapters behind it; nothing above this file knows which is which.
 *
 * Three rules every adapter keeps:
 *
 *   1. **A webhook is a hint, not a fact.** `verifyWebhook` proves the request
 *      came from the provider and names the object; the gateway then reads the
 *      object back from the provider's API (`fetchPayment` / `fetchRefund`)
 *      and acts only on what the API says. A replayed, reordered or forged-but-
 *      validly-signed stale webhook therefore cannot move money on its own.
 *   2. **Minor units in, minor units out.** Each adapter converts to and from
 *      its provider's wire format (Tap: decimal major units; Moyasar: minor
 *      units) with the currency-exponent table, never with floating point.
 *   3. **Test mode only.** An object the provider reports as live is refused.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { PaymentProviderName } from "../books/documents.js";

export type ProviderPaymentStatus =
  | "initiated"
  | "authorized"
  | "captured"
  | "failed"
  | "voided"
  | "refunded"
  | "unknown";

export interface ProviderPayment {
  readonly reference: string;
  readonly status: ProviderPaymentStatus;
  readonly amount_minor: bigint;
  readonly currency: string;
  /** Cumulative refunded amount, where the provider reports one (Moyasar). */
  readonly refunded_minor: bigint | null;
  readonly live: boolean;
  readonly metadata: Readonly<Record<string, string>>;
}

export type ProviderRefundStatus = "pending" | "succeeded" | "failed";

export interface ProviderRefund {
  readonly reference: string;
  readonly payment_reference: string;
  readonly status: ProviderRefundStatus;
  readonly amount_minor: bigint;
  readonly currency: string;
  readonly live: boolean;
}

export interface CreatePaymentRequest {
  readonly amount_minor: bigint;
  readonly currency: string;
  readonly description: string;
  /** Sent to the provider where it accepts one, so a retried create is one charge. */
  readonly idempotency_key: string;
  readonly redirect_url: string;
  readonly webhook_url: string | null;
  readonly metadata: Readonly<Record<string, string>>;
}

export interface CreatedPayment {
  readonly reference: string;
  readonly status: ProviderPaymentStatus;
  /** Where to send the customer to pay (hosted page), if the provider gives one. */
  readonly redirect_url: string | null;
}

export interface VerifiedWebhook {
  /** Stable per provider event across redeliveries: the inbox key. */
  readonly provider_event_id: string;
  readonly object: "payment" | "refund";
  /** The payment the event is about. */
  readonly payment_reference: string;
  /** For a refund object: the refund's own reference. */
  readonly refund_reference: string | null;
}

export interface PaymentProviderAdapter {
  readonly name: PaymentProviderName;
  createPayment(request: CreatePaymentRequest): Promise<CreatedPayment>;
  fetchPayment(reference: string): Promise<ProviderPayment>;
  /** Tap reports refunds as their own objects; Moyasar has none and returns undefined. */
  fetchRefund(reference: string): Promise<ProviderRefund | undefined>;
  refund(paymentReference: string, amountMinor: bigint, currency: string, idempotencyKey: string, reason: string): Promise<ProviderRefund>;
  /** Throws `ProviderRefusal("invalid_signature")` unless the request is the provider's. */
  verifyWebhook(headers: Readonly<Record<string, string | undefined>>, rawBody: string): VerifiedWebhook;
}

export type ProviderRefusalCode =
  | "payments_disabled"
  | "provider_not_configured"
  | "invalid_signature"
  | "malformed_webhook"
  | "live_object"
  | "provider_error"
  | "provider_mismatch";

export class ProviderRefusal extends Error {
  constructor(
    readonly code: ProviderRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = "ProviderRefusal";
  }
}

export interface HttpRequest {
  readonly method: "GET" | "POST";
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
}

export interface HttpResponse {
  readonly status: number;
  readonly body: unknown;
}

/** The one way an adapter reaches the network: injected, so tests never do. */
export type HttpTransport = (request: HttpRequest) => Promise<HttpResponse>;

/** `fetch`, bounded by a timeout. Not used by any test. */
export function fetchTransport(timeoutMs = 10_000): HttpTransport {
  return async (request) => {
    const response = await fetch(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let body: unknown = null;
    try {
      body = text === "" ? null : JSON.parse(text);
    } catch {
      body = null;
    }
    return { status: response.status, body };
  };
}

/** Constant-time comparison of two strings; unequal lengths are unequal. */
export function sameSecret(a: string, b: string): boolean {
  const left = createHash("sha256").update(a, "utf8").digest();
  const right = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(left, right) && a.length === b.length;
}

export function header(headers: Readonly<Record<string, string | undefined>>, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) if (key.toLowerCase() === wanted) return value;
  return undefined;
}

export function objectOf(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ProviderRefusal("malformed_webhook", `${what} is not an object`);
  }
  return value as Record<string, unknown>;
}

export function stringOf(record: Record<string, unknown>, field: string, what: string): string {
  const value = record[field];
  if (typeof value !== "string" || value.trim() === "") throw new ProviderRefusal("malformed_webhook", `${what}.${field} is missing`);
  return value;
}

export function metadataOf(value: unknown): Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, v] of Object.entries(value)) if (typeof v === "string") out[key] = v;
  return out;
}

export function assertOk(response: HttpResponse, provider: PaymentProviderName, what: string): Record<string, unknown> {
  if (response.status < 200 || response.status >= 300) {
    throw new ProviderRefusal("provider_error", `${provider} ${what} answered HTTP ${response.status}`);
  }
  return objectOf(response.body, `${provider} ${what} response`);
}
