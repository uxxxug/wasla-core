/**
 * Moyasar adapter (sandbox only). https://docs.moyasar.com
 *
 *   * Auth: HTTP Basic with the secret key as user, empty password; base
 *     `https://api.moyasar.com/v1`.
 *   * Amounts on the wire are already **minor** units (integers).
 *   * Checkout: a hosted invoice (`POST /invoices`); the customer pays on its
 *     page and the resulting payment carries `invoice_id`. CORE's own
 *     references ride in the invoice's metadata and are read back from the
 *     API, not from the webhook.
 *   * Refunds: `POST /payments/:id/refund` answers with the payment, whose
 *     `refunded` is cumulative. Moyasar has no refund objects, so a refund's
 *     reference is `<payment>:refunded:<cumulative>` — the same name whether
 *     CORE learns of it from its own call or from a `payment_refunded` event.
 *   * Webhooks: JSON `{ id, type, secret_token, live, data }`; `secret_token`
 *     is the shared secret configured on the dashboard, compared in constant
 *     time. `live: true` is refused.
 */
import {
  ProviderRefusal,
  assertOk,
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
  type VerifiedWebhook,
} from "./provider.js";

export const MOYASAR_BASE_URL = "https://api.moyasar.com/v1";

const PAYMENT_STATUS: Readonly<Record<string, ProviderPaymentStatus>> = {
  initiated: "initiated",
  authorized: "authorized",
  paid: "captured",
  captured: "captured",
  failed: "failed",
  voided: "voided",
  refunded: "refunded",
};

function integerMinor(value: unknown, what: string): bigint {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value)) return BigInt(value);
  throw new ProviderRefusal("malformed_webhook", `${what} is not a non-negative integer of minor units`);
}

export const moyasarRefundReference = (paymentReference: string, cumulativeRefunded: bigint): string =>
  `${paymentReference}:refunded:${cumulativeRefunded}`;

export class MoyasarAdapter implements PaymentProviderAdapter {
  readonly name = "moyasar" as const;

  constructor(
    private readonly secretKey: string,
    private readonly webhookSecret: string,
    private readonly http: HttpTransport,
    private readonly baseUrl: string = MOYASAR_BASE_URL,
  ) {}

  private headers(): Record<string, string> {
    const basic = Buffer.from(`${this.secretKey}:`, "utf8").toString("base64");
    return { authorization: `Basic ${basic}`, "content-type": "application/json", accept: "application/json" };
  }

  async createPayment(request: CreatePaymentRequest): Promise<CreatedPayment> {
    if (request.amount_minor > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new ProviderRefusal("provider_error", "moyasar takes amounts as JSON integers; this amount does not fit one");
    }
    const body = {
      amount: Number(request.amount_minor),
      currency: request.currency,
      description: request.description,
      success_url: request.redirect_url,
      back_url: request.redirect_url,
      ...(request.webhook_url === null ? {} : { callback_url: request.webhook_url }),
      metadata: { ...request.metadata, wasla_idempotency_key: request.idempotency_key },
    };
    const invoice = assertOk(
      await this.http({ method: "POST", url: `${this.baseUrl}/invoices`, headers: this.headers(), body: JSON.stringify(body) }),
      "moyasar",
      "create invoice",
    );
    return {
      reference: stringOf(invoice, "id", "moyasar invoice"),
      status: "initiated",
      redirect_url: typeof invoice["url"] === "string" ? invoice["url"] : null,
    };
  }

  private paymentOf(payment: Record<string, unknown>, metadata: Record<string, string>): ProviderPayment {
    const refunded = payment["refunded"];
    return {
      reference: stringOf(payment, "id", "moyasar payment"),
      status: PAYMENT_STATUS[String(payment["status"])] ?? "unknown",
      amount_minor: integerMinor(payment["amount"], "moyasar payment.amount"),
      currency: stringOf(payment, "currency", "moyasar payment"),
      refunded_minor: refunded === undefined || refunded === null ? 0n : integerMinor(refunded, "moyasar payment.refunded"),
      live: payment["live"] === true,
      metadata,
    };
  }

  async fetchPayment(reference: string): Promise<ProviderPayment> {
    const payment = assertOk(
      await this.http({ method: "GET", url: `${this.baseUrl}/payments/${encodeURIComponent(reference)}`, headers: this.headers() }),
      "moyasar",
      "fetch payment",
    );
    let metadata = metadataOf(payment["metadata"]);
    const invoiceId = payment["invoice_id"];
    if (metadata["wasla_invoice_id"] === undefined && typeof invoiceId === "string" && invoiceId !== "") {
      const invoice = assertOk(
        await this.http({ method: "GET", url: `${this.baseUrl}/invoices/${encodeURIComponent(invoiceId)}`, headers: this.headers() }),
        "moyasar",
        "fetch invoice",
      );
      metadata = { ...metadataOf(invoice["metadata"]), ...metadata };
    }
    return this.paymentOf(payment, metadata);
  }

  async fetchRefund(): Promise<undefined> {
    return undefined;
  }

  async refund(paymentReference: string, amountMinor: bigint, currency: string): Promise<ProviderRefund> {
    if (amountMinor > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new ProviderRefusal("provider_error", "moyasar takes amounts as JSON integers; this amount does not fit one");
    }
    const payment = this.paymentOf(
      assertOk(
        await this.http({
          method: "POST",
          url: `${this.baseUrl}/payments/${encodeURIComponent(paymentReference)}/refund`,
          headers: this.headers(),
          body: JSON.stringify({ amount: Number(amountMinor) }),
        }),
        "moyasar",
        "refund payment",
      ),
      {},
    );
    if (payment.currency !== currency) throw new ProviderRefusal("provider_mismatch", "moyasar refunded in another currency");
    return {
      reference: moyasarRefundReference(paymentReference, payment.refunded_minor ?? 0n),
      payment_reference: paymentReference,
      status: (payment.refunded_minor ?? 0n) >= amountMinor ? "succeeded" : "failed",
      amount_minor: amountMinor,
      currency,
      live: payment.live,
    };
  }

  verifyWebhook(_headers: Readonly<Record<string, string | undefined>>, rawBody: string): VerifiedWebhook {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      throw new ProviderRefusal("malformed_webhook", "moyasar webhook body is not JSON");
    }
    const event = objectOf(parsed, "moyasar webhook");
    const token = event["secret_token"];
    if (typeof token !== "string" || !sameSecret(token, this.webhookSecret)) {
      throw new ProviderRefusal("invalid_signature", "moyasar webhook secret_token does not match");
    }
    if (event["live"] === true) throw new ProviderRefusal("live_object", "moyasar webhook is for a live payment; refusing");
    const data = objectOf(event["data"], "moyasar webhook data");
    return {
      provider_event_id: stringOf(event, "id", "moyasar webhook"),
      object: "payment",
      payment_reference: stringOf(data, "id", "moyasar webhook data"),
      refund_reference: null,
    };
  }
}
