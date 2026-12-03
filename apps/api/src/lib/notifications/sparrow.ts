import { NotificationSendError, type SendResult } from "./types.js";

/**
 * Sparrow SMS (Nepal) over its HTTP API v2 (Phase 16, ADR 0022):
 * POST {apiUrl} with token, from (the approved sender identity), to (10-digit Nepali mobile
 * numbers) and text. Sparrow answers JSON with `response_code` 200 when the message is queued.
 * Sparrow delivers to Nepali numbers only: anything else fails permanently. The token is sent in
 * the request body and never logged or stored.
 */
export interface SparrowConfig {
  token: string;
  from: string;
  /** Default https://api.sparrowsms.com/v2/sms/ (tests point it at a local fake). */
  apiUrl: string;
}

export const SPARROW_DEFAULT_URL = "https://api.sparrowsms.com/v2/sms/";
const TIMEOUT_MS = 15_000;

/** +9779812345678 → 9812345678; null when it is not a Nepali mobile number. */
export function sparrowNumber(e164: string): string | null {
  const match = /^\+977(9[678]\d{8})$/.exec(e164);
  return match ? match[1]! : null;
}

export function createSparrowSmsSender(config: SparrowConfig, fetchImpl: typeof fetch = fetch) {
  return async function sendSms(to: string, body: string): Promise<SendResult> {
    const number = sparrowNumber(to);
    if (!number) {
      throw new NotificationSendError("Sparrow SMS sends to Nepali mobile numbers only", true);
    }
    let response: Response;
    try {
      response = await fetchImpl(config.apiUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: new URLSearchParams({
          token: config.token,
          from: config.from,
          to: number,
          text: body,
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new NotificationSendError("Sparrow SMS could not be reached", false);
    }
    const parsed = (await response.json().catch(() => null)) as {
      response_code?: unknown;
      message_id?: unknown;
    } | null;
    const code = parsed?.response_code;
    if (response.ok && code === 200) {
      const id = parsed?.message_id;
      return {
        provider: "sparrow",
        providerMessageId: typeof id === "string" || typeof id === "number" ? String(id) : null,
      };
    }
    const transient = response.status === 429 || response.status >= 500;
    throw new NotificationSendError(
      `Sparrow SMS refused (HTTP ${response.status}${typeof code === "number" ? `, code ${code}` : ""})`,
      !transient,
    );
  };
}
