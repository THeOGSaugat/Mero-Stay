import { SendEmailCommand, SESv2Client } from "@aws-sdk/client-sesv2";
import { NotificationSendError, type EmailBody, type SendResult } from "./types.js";

/**
 * Amazon SES (API v2) email (Phase 16, ADR 0022). Credentials: AWS_ACCESS_KEY_ID and
 * AWS_SECRET_ACCESS_KEY when given, otherwise the SDK's default chain (an IAM role).
 */
export interface SesConfig {
  region: string;
  fromEmail: string;
  accessKeyId?: string | undefined;
  secretAccessKey?: string | undefined;
}

/** What the adapter needs from the SES client (injectable for tests). */
export type SesSend = (command: SendEmailCommand) => Promise<{ MessageId?: string | undefined }>;

/** SES errors worth retrying: throttling, quota, its own outages, network trouble. */
const TRANSIENT = new Set([
  "TooManyRequestsException",
  "LimitExceededException",
  "ThrottlingException",
  "InternalServiceErrorException",
  "ServiceUnavailableException",
  "SendingPausedException",
  "AccountSuspendedException",
  "TimeoutError",
]);

export function classifySesError(err: unknown): NotificationSendError {
  const e = (err ?? {}) as {
    name?: string;
    $retryable?: unknown;
    $metadata?: { httpStatusCode?: number };
  };
  const name = typeof e.name === "string" ? e.name : "Error";
  const status = e.$metadata?.httpStatusCode;
  const transient =
    TRANSIENT.has(name) ||
    e.$retryable !== undefined ||
    status === undefined ||
    status === 429 ||
    status >= 500;
  // The name and status only: SES error text can echo the address, never a key, but keep it short.
  return new NotificationSendError(`SES ${name}${status ? ` (HTTP ${status})` : ""}`, !transient);
}

export function createSesEmailSender(config: SesConfig, send?: SesSend) {
  const client = send
    ? null
    : new SESv2Client({
        region: config.region,
        ...(config.accessKeyId && config.secretAccessKey
          ? {
              credentials: {
                accessKeyId: config.accessKeyId,
                secretAccessKey: config.secretAccessKey,
              },
            }
          : {}),
      });
  const doSend: SesSend = send ?? ((command) => client!.send(command));

  return async function sendEmail(
    to: string,
    subject: string,
    body: EmailBody,
  ): Promise<SendResult> {
    const command = new SendEmailCommand({
      FromEmailAddress: config.fromEmail,
      Destination: { ToAddresses: [to] },
      Content: {
        Simple: {
          Subject: { Data: subject, Charset: "UTF-8" },
          Body: {
            Html: { Data: body.html, Charset: "UTF-8" },
            Text: { Data: body.text, Charset: "UTF-8" },
          },
        },
      },
    });
    try {
      const out = await doSend(command);
      return { provider: "ses", providerMessageId: out.MessageId ?? null };
    } catch (err) {
      throw classifySesError(err);
    }
  };
}
