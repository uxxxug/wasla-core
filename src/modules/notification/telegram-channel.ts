import type { NotificationMessage } from "./domain.js";
import type { ChannelResult, NotificationChannel } from "./ports.js";

/**
 * Telegram Bot API channel adapter (`sendMessage`).
 *
 * The first real provider CORE ships. It is wired only when the process is
 * given `TELEGRAM_BOT_TOKEN`; without it CORE keeps its documented behaviour —
 * notifications queue and end `failed` with `channel_adapter_not_configured`.
 *
 * Outcome mapping follows the Bot API's own error model rather than HTTP
 * folklore:
 *  - `200 {"ok":true}`                      → `accepted` (Telegram reports the
 *    message was accepted for the chat; it has no read receipt for bots, so
 *    `delivered` would be a claim CORE cannot back).
 *  - `429` with `parameters.retry_after`    → `retryable`, honouring the delay.
 *  - `5xx`, timeout, network failure        → `retryable`.
 *  - `400` / `403` (chat not found, bot blocked by the user, bad request)
 *                                            → `permanent`: repeating the same
 *    bytes cannot succeed.
 *
 * The token is part of the URL path, so it is never logged and never placed in
 * a returned `reason`.
 */
export class TelegramBotChannel implements NotificationChannel {
  readonly channel = "telegram" as const;

  constructor(
    private readonly token: string,
    private readonly apiBase = "https://api.telegram.org",
    private readonly timeoutMs = 10_000,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    if (!/^[0-9]+:[A-Za-z0-9_-]{20,}$/.test(token)) {
      throw new Error("TELEGRAM_BOT_TOKEN is not a Bot API token");
    }
  }

  async send(message: NotificationMessage): Promise<ChannelResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const text = message.subject ? `${message.subject}\n\n${message.body}` : message.body;
    try {
      const response = await this.fetchImpl(
        `${this.apiBase.replace(/\/$/, "")}/bot${this.token}/sendMessage`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            chat_id: message.address,
            text: text.slice(0, 4096),
            disable_web_page_preview: true,
          }),
          signal: controller.signal,
          redirect: "manual",
        },
      );
      let parsed: {
        ok?: boolean;
        description?: string;
        result?: { message_id?: number };
        parameters?: { retry_after?: number };
      } = {};
      try {
        parsed = (await response.json()) as typeof parsed;
      } catch {
        parsed = {};
      }
      if (response.status === 200 && parsed.ok === true) {
        const id = parsed.result?.message_id;
        return { outcome: "accepted", provider_message_id: id === undefined ? null : String(id) };
      }
      const description = sanitize(parsed.description ?? `http ${response.status}`);
      if (response.status === 429) {
        const seconds = parsed.parameters?.retry_after;
        return {
          outcome: "retryable",
          reason: `telegram_rate_limited: ${description}`,
          ...(typeof seconds === "number" ? { retry_after_ms: seconds * 1000 } : {}),
        };
      }
      if (response.status >= 500) {
        return { outcome: "retryable", reason: `telegram_unavailable: ${description}` };
      }
      return { outcome: "permanent", reason: `telegram_refused: ${description}` };
    } catch (error) {
      const aborted = error instanceof Error && error.name === "AbortError";
      return {
        outcome: "retryable",
        reason: aborted ? `telegram_timeout_${this.timeoutMs}ms` : "telegram_network_error",
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

function sanitize(value: string): string {
  return value.replace(/bot[0-9]+:[A-Za-z0-9_-]+/g, "bot<redacted>").slice(0, 200);
}

/** Builds the channel list a process is configured for. Empty when unset. */
export function channelsFromEnv(env: NodeJS.ProcessEnv): NotificationChannel[] {
  const token = env["TELEGRAM_BOT_TOKEN"]?.trim();
  if (!token) return [];
  return [new TelegramBotChannel(token, env["TELEGRAM_API_BASE"]?.trim() || undefined)];
}
