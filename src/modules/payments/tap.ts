/**
 * Tap Payments adapter (sandbox only). https://developers.tap.company
 *
 *   * Auth: `Authorization: Bearer sk_test_…`; base `https://api.tap.company/v2`.
 *   * Amounts on the wire are decimal **major** units; converted with the
 *     currency-exponent table (`formatMinor` / `parseMajor`), never floats.
 *   * Webhooks: Tap POSTs the charge (or refund) object with a `hashstring`
 *     header — HMAC-SHA256 (hex), keyed with the secret API key, over
 *     `x_id{id}x_amount{amount}x_currency{currency}x_gateway_reference{…}`
 *     `x_payment_reference{…}x_status{status}x_created{transaction.created}`,
 *     the amount fixed to the currency's decimals.
 */
import { createHmac } from "node:crypto";
import { formatMinor, parseMajor } from "../books/currency.js";
import {
  ProviderRefusal,
  assertOk,
  header,
  metadataOf,
  objectOf,
  sameSecret,
  stringOf,
  type CreatePaymentRequest,
  type CreatedPayment,
  type HttpTransport,
  type PaymentProviderAdapter,
  type ProviderPayment,
  type ProviderPaymentStatus,
  type ProviderRefund,
  type ProviderRefundStatus,
  type VerifiedWebhook,
} from "./provider.js";

export const TAP_BASE_URL = "https://api.tap.company/v2";

const CHARGE_STATUS: Readonly<Record<string, ProviderPaymentStatus>> = {
  INITIATED: "initiated",
  IN_PROGRESS: "initiated",
  AUTHORIZED: "authorized",
  CAPTURED: "captured",
  VOID: "voided",
  ABANDONED: "failed",
  CANCELLED: "failed",
  FAILED: "failed",
  DECLINED: "failed",
  RESTRICTED: "failed",
  TIMEDOUT: "failed",
};

const REFUND_STATUS: Readonly<Record<string, ProviderRefundStatus>> = {
  INITIATED: "pending",
  PENDING: "pending",
  IN_PROGRESS: "pending",
  REFUNDED: "succeeded",
  SUCCEEDED: "succeeded",
  FAILED: "failed",
  CANCELLED: "failed",
  DECLINED: "failed",
};

/** Tap amounts arrive as JSON numbers or strings; read them through the decimal text. */
function minorOf(value: unknown, currency: string, what: string): bigint {
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value : null;
  if (text === null || /e/i.test(text)) throw new ProviderRefusal("malformed_webhook", `${what}.amount is not a decimal`);
  try {
    return parseMajor(text, currency);
  } catch (error) {
    throw new ProviderRefusal("malformed_webhook", `${what}.amount: ${(error as Error).message}`);
  }
}

/** The amount as Tap signs it: fixed to the currency's decimals. */
function signedAmount(value: unknown, currency: string): string {
  return formatMinor(minorOf(value, currency, "tap object"), currency);
}

export function tapHashstring(object: Record<string, unknown>, secretKey: string): string {
  const currency = stringOf(object, "currency", "tap object");
  const reference = typeof object["reference"] === "object" && object["reference"] !== null ? (object["reference"] as Record<string, unknown>) : {};
  const transaction =
    typeof object["transaction"] === "object" && object["transaction"] !== null ? (object["transaction"] as Record<string, unknown>) : {};
  const text = (value: unknown): string => (typeof value === "string" || typeof value === "number" ? String(value) : "");
  const signed =
    `x_id${text(object["id"])}` +
    `x_amount${signedAmount(object["amount"], currency)}` +
    `x_currency${currency}` +
    `x_gateway_reference${text(reference["gateway"])}` +
    `x_payment_reference${text(reference["payment"])}` +
    `x_status${text(object["status"])}` +
    `x_created${text(transaction["created"])}`;
  return createHmac("sha256", secretKey).update(signed, "utf8").digest("hex");
}

export class TapAdapter implements PaymentProviderAdapter {
  readonly name = "tap" as const;

  constructor(
    private readonly secretKey: string,
    private readonly http: HttpTransport,
    private readonly baseUrl: string = TAP_BASE_URL,
  ) {}

  private headers(): Record<string, string> {
    return { authorization: `Bearer ${this.secretKey}`, "content-type": "application/json", accept: "application/json" };
  }

  async createPayment(request: CreatePaymentRequest): Promise<CreatedPayment> {
    const body = {
      amount: formatMinor(request.amount_minor, request.currency),
      currency: request.currency,
      threeDSecure: true,
      save_card: false,
      description: request.description,
      metadata: request.metadata,
      reference: { transaction: request.idempotency_key, order: request.idempotency_key },
      customer: { first_name: "WASLA customer" },
      source: { id: "src_all" },
      redirect: { url: request.redirect_url },
      ...(request.webhook_url === null ? {} : { post: { url: request.webhook_url } }),
    };
    const charge = assertOk(
      await this.http({ method: "POST", url: `${this.baseUrl}/charges`, headers: this.headers(), body: JSON.stringify(body) }),
      "tap",
      "create charge",
    );
    if (charge["live_mode"] === true) throw new ProviderRefusal("live_object", "tap created a live charge; refusing");
    const transaction = charge["transaction"];
    const url = typeof transaction === "object" && transaction !== null ? (transaction as Record<string, unknown>)["url"] : null;
    return {
      reference: stringOf(charge, "id", "tap charge"),
      status: CHARGE_STATUS[String(charge["status"])] ?? "unknown",
      redirect_url: typeof url === "string" ? url : null,
    };
  }

  async fetchPayment(reference: string): Promise<ProviderPayment> {
    const charge = assertOk(
      await this.http({ method: "GET", url: `${this.baseUrl}/charges/${encodeURIComponent(reference)}`, headers: this.headers() }),
      "tap",
      "retrieve charge",
    );
    const currency = stringOf(charge, "currency", "tap charge");
    return {
      reference: stringOf(charge, "id", "tap charge"),
      status: CHARGE_STATUS[String(charge["status"])] ?? "unknown",
      amount_minor: minorOf(charge["amount"], currency, "tap charge"),
      currency,
      refunded_minor: null,
      live: charge["live_mode"] === true,
      metadata: metadataOf(charge["metadata"]),
    };
  }

  private refundOf(refund: Record<string, unknown>): ProviderRefund {
    const currency = stringOf(refund, "currency", "tap refund");
    return {
      reference: stringOf(refund, "id", "tap refund"),
      payment_reference: stringOf(refund, "charge_id", "tap refund"),
      status: REFUND_STATUS[String(refund["status"])] ?? "pending",
      amount_minor: minorOf(refund["amount"], currency, "tap refund"),
      currency,
      live: refund["live_mode"] === true,
    };
  }

  async fetchRefund(reference: string): Promise<ProviderRefund> {
    return this.refundOf(
      assertOk(
        await this.http({ method: "GET", url: `${this.baseUrl}/refunds/${encodeURIComponent(reference)}`, headers: this.headers() }),
        "tap",
        "retrieve refund",
      ),
    );
  }

  async refund(paymentReference: string, amountMinor: bigint, currency: string, idempotencyKey: string, reason: string): Promise<ProviderRefund> {
    // The key travels in metadata; the gateway, not the provider, is what makes a retry one refund.
    const body = {
      charge_id: paymentReference,
      amount: formatMinor(amountMinor, currency),
      currency,
      reason,
      metadata: { wasla_idempotency_key: idempotencyKey },
    };
    return this.refundOf(
      assertOk(
        await this.http({ method: "POST", url: `${this.baseUrl}/refunds`, headers: this.headers(), body: JSON.stringify(body) }),
        "tap",
        "create refund",
      ),
    );
  }

  verifyWebhook(headers: Readonly<Record<string, string | undefined>>, rawBody: string): VerifiedWebhook {
    const given = header(headers, "hashstring");
    if (!given) throw new ProviderRefusal("invalid_signature", "tap webhook carries no hashstring");
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      throw new ProviderRefusal("malformed_webhook", "tap webhook body is not JSON");
    }
    const object = objectOf(parsed, "tap webhook");
    if (!sameSecret(tapHashstring(object, this.secretKey), given.trim().toLowerCase())) {
      throw new ProviderRefusal("invalid_signature", "tap webhook hashstring does not match");
    }
    if (object["live_mode"] === true) throw new ProviderRefusal("live_object", "tap webhook is for a live object; refusing");
    const id = stringOf(object, "id", "tap webhook");
    const status = String(object["status"] ?? "");
    // Tap ids are prefixed by object type: chg_… charges, re_… refunds.
    if (id.startsWith("re_")) {
      return {
        provider_event_id: `${id}:${status}`,
        object: "refund",
        payment_reference: stringOf(object, "charge_id", "tap refund webhook"),
        refund_reference: id,
      };
    }
    return { provider_event_id: `${id}:${status}`, object: "payment", payment_reference: id, refund_reference: null };
  }
}
