import type { Logger } from "pino";
import type { EmailBody, NotificationProvider, SendResult } from "./types.js";

/**
 * The log adapter (development, tests, CI, and production with NOTIFICATIONS_MODE=log): nothing is
 * sent; each message is written to the log instead.
 *
 * `redact` (always on in production): only the channel, template subject and a masked recipient
 * are logged, never a body, because bodies hold personal data and setup links (CLAUDE.md §4).
 * Off in development, so a developer can read the email or SMS (and open a setup link) in the
 * terminal.
 */
export function createLogProvider({
  logger,
  redact,
}: {
  logger: Pick<Logger, "info">;
  redact: boolean;
}): NotificationProvider {
  let sent = 0;
  const result = (): SendResult => ({ provider: "log", providerMessageId: `log-${++sent}` });
  const mask = (to: string) =>
    to.includes("@") ? to.replace(/^(.).*@/, "$1***@") : `***${to.slice(-3)}`;

  return {
    sendEmail(to: string, subject: string, body: EmailBody): Promise<SendResult> {
      logger.info(
        redact
          ? { channel: "email", to: mask(to), subject }
          : { channel: "email", to, subject, text: body.text },
        "notification (log adapter, not sent)",
      );
      return Promise.resolve(result());
    },
    sendSms(to: string, body: string): Promise<SendResult> {
      logger.info(
        redact ? { channel: "sms", to: mask(to) } : { channel: "sms", to, text: body },
        "notification (log adapter, not sent)",
      );
      return Promise.resolve(result());
    },
  };
}
