import { lastServiceDate } from "./payouts.js";

/**
 * Reviews (Phase 15, ADR 0021). Pure, unit-tested; the reviews service applies them and the
 * database (reviews_guard) re-checks eligibility.
 *
 * - **Verified only** (owner decision 2026-11-28): the booking's own customer may review a booking
 *   item once its service is OVER in Nepal time (the day after its last service date), if it was
 *   confirmed and neither cancelled nor voided. One review per booking item.
 * - Rating 1–5 (whole stars), an optional title and text. Auto-published; an admin can hide it.
 * - The listing's rating is computed from its PUBLISHED reviews when read (never stored).
 */

export const MIN_RATING = 1;
export const MAX_RATING = 5;
export const MAX_REVIEW_TITLE = 120;
export const MAX_REVIEW_BODY = 2000;

/** Item statuses of a booking that took place (nothing marks items COMPLETED automatically yet). */
const TOOK_PLACE = ["CONFIRMED", "IN_PROGRESS", "COMPLETED"];

export type ReviewRefusal = "ALREADY_REVIEWED" | "NOT_REVIEWABLE_STATUS" | "SERVICE_NOT_OVER";

export interface ReviewCandidate {
  status: string;
  voided: boolean;
  startDate: string;
  endDate: string | null;
  hasReview: boolean;
}

/** Whether the customer may review this item today (Nepal date). Ownership is checked by the caller. */
export function reviewEligibility(
  item: ReviewCandidate,
  todayNepal: string,
): { ok: true } | { ok: false; refusal: ReviewRefusal } {
  if (item.hasReview) return { ok: false, refusal: "ALREADY_REVIEWED" };
  if (!TOOK_PLACE.includes(item.status) || item.voided) {
    return { ok: false, refusal: "NOT_REVIEWABLE_STATUS" };
  }
  if (lastServiceDate(item.startDate, item.endDate) >= todayNepal) {
    return { ok: false, refusal: "SERVICE_NOT_OVER" };
  }
  return { ok: true };
}

export function isValidRating(rating: number): boolean {
  return Number.isInteger(rating) && rating >= MIN_RATING && rating <= MAX_RATING;
}

/**
 * A listing's rating from its published reviews: the count, and the average to one decimal,
 * rounded half up ("4.5"); null when there are none. Integer arithmetic only.
 */
export function ratingSummary(
  count: number,
  sum: number,
): { count: number; average: string | null } {
  if (!Number.isInteger(count) || !Number.isInteger(sum) || count < 0 || sum < 0) {
    throw new RangeError("count and sum must be non-negative integers");
  }
  if (count === 0) return { count: 0, average: null };
  if (sum < count * MIN_RATING || sum > count * MAX_RATING) {
    throw new RangeError("sum out of range for that many ratings");
  }
  // round_half_up(sum / count × 10) = floor((20 × sum + count) / (2 × count))
  const tenths = Math.floor((20 * sum + count) / (2 * count));
  return { count, average: `${Math.floor(tenths / 10)}.${tenths % 10}` };
}

/** How a reviewer is shown publicly: first name and last initial ("Sita R."), never in full. */
export function reviewerDisplayName(fullName: string): string {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "Traveller";
  const first = parts[0]!;
  const last = parts.length > 1 ? parts[parts.length - 1]! : "";
  return last ? `${first} ${last[0]!.toUpperCase()}.` : first;
}
