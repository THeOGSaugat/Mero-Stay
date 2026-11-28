import { fromDbDate } from "../../domain/dates.js";
import { reviewPhotoPath } from "../../domain/photos.js";
import { reviewerDisplayName } from "../../domain/reviews.js";
import { pageInfo, type Page } from "../../lib/pagination.js";
import type { ReviewRow } from "./reviews.service.js";

/**
 * Reviews in API responses (ADR 0021). Public and partner views show the reviewer as first name
 * and last initial, never contact data; a photo appears publicly only once approved. Admin views
 * add the moderation fields and the photo in any state.
 */

function photoOf(row: ReviewRow, audience: "public" | "author" | "admin") {
  const photo = row.photo;
  if (!photo) return null;
  if (audience === "public" && photo.status !== "APPROVED") return null;
  return {
    id: photo.id,
    url: reviewPhotoPath(photo.id),
    ...(audience === "public" ? {} : { status: photo.status }),
  };
}

export function serializePublicReview(row: ReviewRow) {
  return {
    id: row.id,
    rating: row.rating,
    title: row.title,
    body: row.body,
    reviewer: reviewerDisplayName(row.author.fullName),
    stayedOn: fromDbDate(row.bookingItem.startDate),
    photo: photoOf(row, "public"),
    createdAt: row.createdAt.toISOString(),
  };
}

/** What the author sees of their own review (the photo in any state). */
export function serializeOwnReview(row: ReviewRow) {
  return {
    ...serializePublicReview(row),
    status: row.status,
    listing: { id: row.listing.id, title: row.listing.title },
    photo: photoOf(row, "author"),
  };
}

/** A partner's view: read-only, the published photo only, and whether an admin hid the review. */
export function serializePartnerReview(row: ReviewRow) {
  return {
    ...serializePublicReview(row),
    status: row.status,
    listing: { id: row.listing.id, title: row.listing.title },
    tripReference: row.bookingItem.trip.reference,
  };
}

export function serializeAdminReview(row: ReviewRow) {
  return {
    ...serializePublicReview(row),
    status: row.status,
    reviewerFullName: row.author.fullName,
    listing: { id: row.listing.id, title: row.listing.title },
    provider: { id: row.provider.id, name: row.provider.displayName },
    tripReference: row.bookingItem.trip.reference,
    photo: photoOf(row, "admin"),
    hiddenAt: row.hiddenAt?.toISOString() ?? null,
    hiddenReason: row.hiddenReason,
  };
}

export function serializeReviewsPage<T>(
  rows: ReviewRow[],
  total: number,
  page: Page,
  fn: (r: ReviewRow) => T,
) {
  return { data: rows.map(fn), page: pageInfo(page, total) };
}

export function serializeReviewPhoto(
  photo: NonNullable<ReviewRow["photo"]> & { review: ReviewRow },
) {
  return {
    id: photo.id,
    url: reviewPhotoPath(photo.id),
    status: photo.status,
    mimeType: photo.mimeType,
    sizeBytes: photo.sizeBytes,
    decisionNote: photo.decisionNote,
    decidedAt: photo.decidedAt?.toISOString() ?? null,
    createdAt: photo.createdAt.toISOString(),
    review: serializeAdminReview(photo.review),
  };
}
