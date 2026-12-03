import type { Logger } from "pino";
import type { PrismaClient } from "../generated/prisma/client.js";
import {
  NOTIFICATION_MAX_ATTEMPTS,
  NOTIFICATION_STALE_CLAIM_MS,
  retryDelayMs,
} from "../domain/notification-retry.js";
import { NotificationSendError, type NotificationProvider } from "../lib/notifications/index.js";
import {
  renderEmail,
  renderSms,
  TemplateError,
  type RenderContext,
} from "../modules/notifications/templates.js";

/**
 * The notifications worker (Phase 16, ADR 0022): sends what the outbox holds.
 *
 * 1. Claim: one statement takes up to `batchSize` due PENDING rows with FOR UPDATE SKIP LOCKED and
 *    marks them PROCESSING (attempts + 1). Concurrent workers get disjoint rows; a claimed row is no
 *    longer PENDING, so running the worker twice never sends a row twice.
 * 2. Send each row through the provider (SES / Sparrow, or the log adapter).
 * 3. Record: SENT only after the provider accepted it; otherwise back to PENDING with a later
 *    next_attempt_at (transient error, attempts left) or FAILED with the error (owner decision
 *    2026-12-02: 5 attempts). A sensitive payload (setup link) is erased once the row is final.
 *
 * A worker that dies between 2 and 3 leaves the row PROCESSING; after NOTIFICATION_STALE_CLAIM_MS
 * the next run takes it back. That message may then go out twice (at-least-once delivery): the
 * provider may have accepted it before the crash. Losing it is the worse outcome.
 */

export interface NotificationsJobDeps {
  prisma: PrismaClient;
  provider: NotificationProvider;
  render: RenderContext;
  now?: () => Date;
  logger?: Pick<Logger, "info" | "warn" | "error" | "debug">;
}

export interface NotificationsRunResult {
  sent: number;
  retrying: number;
  failed: number;
  reclaimed: number;
  batches: number;
}

interface ClaimedRow {
  id: string;
  channel: "EMAIL" | "SMS";
  recipient: string;
  template: string;
  payload: unknown;
  attempts: number;
  sensitive: boolean;
}

export const NOTIFICATIONS_BATCH_SIZE = 50;
export const NOTIFICATIONS_MAX_BATCHES = 20;

/** Takes back rows whose worker died mid-send (see above); FAILED if no attempt is left. */
export async function reclaimStaleClaims(prisma: PrismaClient, at: Date): Promise<number> {
  const before = new Date(at.getTime() - NOTIFICATION_STALE_CLAIM_MS);
  return prisma.$executeRaw`
    UPDATE notifications
    SET status = CASE WHEN attempts >= ${NOTIFICATION_MAX_ATTEMPTS}
                      THEN 'FAILED'::notification_status ELSE 'PENDING'::notification_status END,
        error_message = 'The worker stopped while sending (claim timed out)',
        payload = CASE WHEN sensitive AND attempts >= ${NOTIFICATION_MAX_ATTEMPTS}
                       THEN '{}'::jsonb ELSE payload END,
        locked_at = NULL,
        next_attempt_at = ${at},
        updated_at = ${at}
    WHERE status = 'PROCESSING' AND locked_at < ${before}`;
}

/** Claims up to `limit` due rows for this worker (FOR UPDATE SKIP LOCKED). */
export async function claimDueNotifications(
  prisma: PrismaClient,
  at: Date,
  limit: number,
): Promise<ClaimedRow[]> {
  return prisma.$queryRaw<ClaimedRow[]>`
    WITH due AS (
      SELECT id FROM notifications
      WHERE status = 'PENDING' AND next_attempt_at <= ${at}
      ORDER BY next_attempt_at, created_at
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE notifications AS n
    SET status = 'PROCESSING', attempts = n.attempts + 1, locked_at = ${at}, updated_at = ${at}
    FROM due
    WHERE n.id = due.id
    RETURNING n.id::text AS id, n.channel::text AS channel, n.recipient, n.template, n.payload,
              n.attempts, n.sensitive`;
}

async function deliver(row: ClaimedRow, deps: NotificationsJobDeps) {
  if (row.channel === "EMAIL") {
    const email = renderEmail(row.template, row.payload, deps.render);
    return deps.provider.sendEmail(row.recipient, email.subject, {
      html: email.html,
      text: email.text,
    });
  }
  return deps.provider.sendSms(row.recipient, renderSms(row.template, row.payload, deps.render));
}

/** What a failure means: permanent or not, and a message safe to store (no secret, no body). */
function describeFailure(err: unknown): { permanent: boolean; message: string } {
  if (err instanceof NotificationSendError)
    return { permanent: err.permanent, message: err.message };
  if (err instanceof TemplateError) return { permanent: true, message: `Template: ${err.message}` };
  const name = err instanceof Error ? err.name : "unknown";
  return { permanent: false, message: `Unexpected error (${name})` };
}

type Outcome = "sent" | "retrying" | "failed";

/** Sends one claimed row and records the result (only on a row this worker still holds). */
export async function processClaimed(
  row: ClaimedRow,
  deps: NotificationsJobDeps,
): Promise<Outcome> {
  const now = deps.now ?? (() => new Date());
  const erased = row.sensitive ? { payload: {} } : {};
  try {
    const result = await deliver(row, deps);
    const at = now();
    await deps.prisma.notification.updateMany({
      where: { id: row.id, status: "PROCESSING" },
      data: {
        status: "SENT",
        sentAt: at,
        provider: result.provider,
        providerMessageId: result.providerMessageId,
        errorMessage: null,
        lockedAt: null,
        updatedAt: at,
        ...erased,
      },
    });
    return "sent";
  } catch (err) {
    const { permanent, message } = describeFailure(err);
    const at = now();
    const delay = retryDelayMs(row.attempts, permanent);
    if (delay === null) {
      await deps.prisma.notification.updateMany({
        where: { id: row.id, status: "PROCESSING" },
        data: { status: "FAILED", errorMessage: message, lockedAt: null, updatedAt: at, ...erased },
      });
      deps.logger?.warn(
        { notificationId: row.id, template: row.template, attempts: row.attempts, error: message },
        "notifications: failed for good",
      );
      return "failed";
    }
    await deps.prisma.notification.updateMany({
      where: { id: row.id, status: "PROCESSING" },
      data: {
        status: "PENDING",
        errorMessage: message,
        lockedAt: null,
        nextAttemptAt: new Date(at.getTime() + delay),
        updatedAt: at,
      },
    });
    return "retrying";
  }
}

/** One run: take back stale claims, then claim and send batches until nothing is due. */
export async function runNotificationsOnce(
  deps: NotificationsJobDeps,
  { batchSize = NOTIFICATIONS_BATCH_SIZE, maxBatches = NOTIFICATIONS_MAX_BATCHES } = {},
): Promise<NotificationsRunResult> {
  const now = deps.now ?? (() => new Date());
  const result: NotificationsRunResult = {
    sent: 0,
    retrying: 0,
    failed: 0,
    reclaimed: await reclaimStaleClaims(deps.prisma, now()),
    batches: 0,
  };
  while (result.batches < maxBatches) {
    const rows = await claimDueNotifications(deps.prisma, now(), batchSize);
    result.batches += 1;
    for (const row of rows) result[await processClaimed(row, deps)] += 1;
    if (rows.length < batchSize) break;
  }
  return result;
}

export interface NotificationsLoop {
  stop: () => Promise<void>;
  runs: () => number;
}

/** Runs now and every `intervalMs`, never overlapping itself; a failed run is retried next tick. */
export function startNotificationsLoop(
  deps: NotificationsJobDeps & { logger: Pick<Logger, "info" | "warn" | "error" | "debug"> },
  intervalMs: number,
): NotificationsLoop {
  let stopped = false;
  let completed = 0;
  let timer: NodeJS.Timeout | undefined;
  let current: Promise<void> = Promise.resolve();
  const tick = (): void => {
    current = (async () => {
      try {
        const result = await runNotificationsOnce(deps);
        if (result.sent + result.retrying + result.failed + result.reclaimed > 0) {
          deps.logger.info(result, "notifications: run finished");
        } else {
          deps.logger.debug(result, "notifications: nothing due");
        }
      } catch (err) {
        deps.logger.error({ err }, "notifications: run failed; retrying on the next tick");
      } finally {
        completed += 1;
        if (!stopped) timer = setTimeout(tick, intervalMs);
      }
    })();
  };
  tick();
  return {
    stop: async () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      await current;
    },
    runs: () => completed,
  };
}
