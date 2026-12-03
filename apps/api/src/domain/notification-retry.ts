/**
 * When a failed notification is tried again (Phase 16, ADR 0022; owner decision 2026-12-02):
 * up to 5 attempts, waiting about 1 min, 5 min, 30 min and 2 h between them. A permanent error
 * (an invalid address, a rejected message) is not retried.
 */
export const NOTIFICATION_MAX_ATTEMPTS = 5;
export const NOTIFICATION_RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000];

/** A claim older than this is taken back (the worker that held it died mid-send). */
export const NOTIFICATION_STALE_CLAIM_MS = 15 * 60_000;

/**
 * After a failed attempt (`attempts` = attempts made so far, this one included): the delay
 * before the next attempt, or null when the row is FAILED for good.
 */
export function retryDelayMs(attempts: number, permanent: boolean): number | null {
  if (permanent || attempts >= NOTIFICATION_MAX_ATTEMPTS) return null;
  return NOTIFICATION_RETRY_DELAYS_MS[Math.max(0, attempts - 1)] ?? null;
}
