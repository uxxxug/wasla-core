/**
 * The payment layer's switch (ADR 0029 §8). Fail closed:
 *
 *   * `WASLA_PAYMENTS_MODE` unset, empty or `disabled` → no provider is
 *     reachable at all. This is the default.
 *   * `sandbox` → providers are reachable with **test** credentials only.
 *   * Anything else — `production`, `live`, a typo — refuses to start. There is
 *     no value that enables real payments: that needs real merchant accounts
 *     per book and the owner's approval, and then a reviewed change to this
 *     file, not an environment variable.
 *
 * Credentials are per book and provider, so the books stay separate down to
 * the merchant account (ADR 0029 §2):
 *
 *   WASLA_PAYMENTS_<BOOK>_<PROVIDER>_SECRET_KEY       e.g. WASLA_PAYMENTS_MARKET_TAP_SECRET_KEY
 *   WASLA_PAYMENTS_<BOOK>_MOYASAR_WEBHOOK_SECRET      Moyasar's shared webhook secret
 *
 * A secret key must be a test key (`sk_test_…`, the prefix both Tap and
 * Moyasar use). A live key (`sk_live_…`) anywhere in the environment refuses
 * start-up even when payments are disabled, so a live key cannot sit unnoticed
 * waiting for the switch. Values are never logged or echoed in an error.
 */
import { FINANCE_BOOKS, type FinanceBook } from "../books/domain.js";
import { PAYMENT_PROVIDERS, type PaymentProviderName } from "../books/documents.js";

export type PaymentsMode = "disabled" | "sandbox";

export interface ProviderCredentials {
  readonly secret_key: string;
  /** Moyasar only: the shared secret its webhooks carry. Tap signs with the secret key. */
  readonly webhook_secret: string | null;
}

export interface PaymentsConfig {
  readonly mode: PaymentsMode;
  /** Keyed `${book}:${provider}`; only pairs with complete test credentials. */
  readonly credentials: ReadonlyMap<string, ProviderCredentials>;
}

export class PaymentsConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PaymentsConfigError";
  }
}

const TEST_KEY = /^sk_test_[A-Za-z0-9_]{8,}$/;
const LIVE_KEY = /^sk_live_/;

export const DISABLED_PAYMENTS: PaymentsConfig = Object.freeze({ mode: "disabled", credentials: new Map() });

const envName = (book: FinanceBook, provider: PaymentProviderName, what: string): string =>
  `WASLA_PAYMENTS_${book.toUpperCase()}_${provider.toUpperCase()}_${what}`;

export const credentialKey = (book: FinanceBook, provider: PaymentProviderName): string => `${book}:${provider}`;

export function parsePaymentsConfig(env: Readonly<Record<string, string | undefined>>): PaymentsConfig {
  for (const [name, value] of Object.entries(env)) {
    if (name.startsWith("WASLA_PAYMENTS_") && typeof value === "string" && LIVE_KEY.test(value.trim())) {
      throw new PaymentsConfigError(
        `${name} holds a live key; CORE refuses to start with live payment credentials (ADR 0029 §8)`,
      );
    }
  }
  const raw = (env["WASLA_PAYMENTS_MODE"] ?? "").trim();
  if (raw === "" || raw === "disabled") return DISABLED_PAYMENTS;
  if (raw !== "sandbox") {
    throw new PaymentsConfigError(
      `WASLA_PAYMENTS_MODE="${raw}" is not "disabled" or "sandbox"; production payments need real provider ` +
        "accounts per book and the owner's approval, and no setting enables them",
    );
  }
  const credentials = new Map<string, ProviderCredentials>();
  for (const book of FINANCE_BOOKS) {
    for (const provider of PAYMENT_PROVIDERS) {
      const secretName = envName(book, provider, "SECRET_KEY");
      const secret = env[secretName]?.trim();
      if (!secret) continue;
      if (!TEST_KEY.test(secret)) {
        throw new PaymentsConfigError(`${secretName} is not a test secret key (sk_test_…); sandbox mode takes test keys only`);
      }
      let webhookSecret: string | null = null;
      if (provider === "moyasar") {
        const webhookName = envName(book, provider, "WEBHOOK_SECRET");
        webhookSecret = env[webhookName]?.trim() || null;
        if (webhookSecret === null || webhookSecret.length < 16) {
          throw new PaymentsConfigError(`${webhookName} must be set (16+ characters) when ${secretName} is`);
        }
      }
      credentials.set(credentialKey(book, provider), { secret_key: secret, webhook_secret: webhookSecret });
    }
  }
  return { mode: "sandbox", credentials };
}
