/**
 * Sending email and SMS (Phase 16, ADR 0022). The outbox worker talks to a NotificationProvider;
 * which one is chosen from the environment (index.ts): Amazon SES + Sparrow SMS in production, the
 * log adapter everywhere else (development, tests, CI never call a real service).
 */

export interface EmailBody {
  html: string;
  text: string;
}

export interface SendResult {
  /** The adapter that sent it ("ses", "sparrow", "log"), stored on the row. */
  provider: string;
  /** The service's id for the message, when it gives one. */
  providerMessageId: string | null;
}

export interface NotificationProvider {
  sendEmail(to: string, subject: string, body: EmailBody): Promise<SendResult>;
  /** `to` in E.164 (+977…); `body` at most 160 characters. */
  sendSms(to: string, body: string): Promise<SendResult>;
}

/**
 * A send that did not happen. `permanent`: retrying cannot help (an invalid address, a rejected
 * message); otherwise the worker retries later (an outage, throttling, a timeout). The message is
 * stored on the row: it never contains a key, token or message body.
 */
export class NotificationSendError extends Error {
  constructor(
    message: string,
    readonly permanent: boolean,
  ) {
    super(message);
    this.name = "NotificationSendError";
  }
}
