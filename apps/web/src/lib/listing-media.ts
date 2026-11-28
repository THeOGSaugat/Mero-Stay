import type { ListingPhoto, RatingSummary } from "./api-types";
import { illustrationFor } from "./categories";

/**
 * Listing photos and ratings in the web app (Phase 15, ADR 0021). A listing with photos shows its
 * own (served by the API at /api/v1/listing-photos/:id, unoptimised: no resizing service yet); one
 * without shows the per-type illustrative image, labelled as such (ADR 0019).
 */

export interface ListingImage {
  src: string;
  alt: string;
  illustrative: boolean;
}

export function listingImage(listing: {
  title: string;
  photo?: ListingPhoto | null;
  listingType: { unitLabel: string };
}): ListingImage {
  if (listing.photo) {
    return { src: listing.photo.url, alt: `Photo of ${listing.title}`, illustrative: false };
  }
  const illustration = illustrationFor(listing.listingType);
  return { src: illustration.image, alt: illustration.imageAlt, illustrative: true };
}

/** "4.5 out of 5 · 2 reviews", or null when there are none (then nothing is shown). */
export function ratingLabel(rating: RatingSummary | undefined): string | null {
  if (!rating || rating.count === 0 || !rating.average) return null;
  return `${rating.average} out of 5 · ${rating.count} review${rating.count === 1 ? "" : "s"}`;
}

/** Whole stars for a 1–5 rating, for display only ("★★★★☆"). */
export function starsOf(rating: number): string {
  const full = Math.max(0, Math.min(5, Math.round(rating)));
  return "★".repeat(full) + "☆".repeat(5 - full);
}
