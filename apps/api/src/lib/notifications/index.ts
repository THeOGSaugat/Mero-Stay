import type { Logger } from "pino";
import { createLogProvider } from "./log.js";
import { createSesEmailSender, type SesConfig } from "./ses.js";
import { createSparrowSmsSender, type SparrowConfig } from "./sparrow.js";
import type { NotificationProvider } from "./types.js";

export * from "./types.js";
export { createLogProvider } from "./log.js";
export { classifySesError, createSesEmailSender } from "./ses.js";
export { createSparrowSmsSender, sparrowNumber, SPARROW_DEFAULT_URL } from "./sparrow.js";

/**
 * How notifications leave (Phase 16, ADR 0022):
 * - "log": nothing is sent, messages are logged (redacted in production). Always used outside
 *   production, so development, tests and CI never call SES or Sparrow.
 * - "live": Amazon SES for email, Sparrow SMS for SMS (production only; parseEnv refuses to start
 *   without their settings).
 */
export type NotificationsDelivery =
  { mode: "log"; redact: boolean } | { mode: "live"; ses: SesConfig; sparrow: SparrowConfig };

export function createNotificationProvider(
  delivery: NotificationsDelivery,
  logger: Pick<Logger, "info">,
): NotificationProvider {
  if (delivery.mode === "log") return createLogProvider({ logger, redact: delivery.redact });
  return {
    sendEmail: createSesEmailSender(delivery.ses),
    sendSms: createSparrowSmsSender(delivery.sparrow),
  };
}
