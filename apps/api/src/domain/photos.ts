/**
 * Listing photos (Phase 15, ADR 0021). Pure, unit-tested.
 *
 * A listing has up to MAX_PHOTOS_PER_LISTING active photos in a gallery order; position 0 is the
 * primary photo (cards and the listing header). Partners reorder by sending the full order.
 */

export const MAX_PHOTOS_PER_LISTING = 20;

/** The next free position at the end of the gallery. */
export function nextPhotoPosition(positions: readonly number[]): number {
  return positions.length === 0 ? 0 : Math.max(...positions) + 1;
}

/**
 * New positions from a requested order. The request must name every active photo exactly once
 * (so nothing is dropped or duplicated by a stale client).
 */
export function planPhotoOrder(
  activeIds: readonly string[],
  requested: readonly string[],
): { ok: true; positions: { id: string; position: number }[] } | { ok: false; problem: string } {
  if (new Set(requested).size !== requested.length)
    return { ok: false, problem: "duplicate photo" };
  const active = new Set(activeIds);
  if (requested.length !== active.size || !requested.every((id) => active.has(id))) {
    return { ok: false, problem: "the order must list every photo of the listing exactly once" };
  }
  return { ok: true, positions: requested.map((id, position) => ({ id, position })) };
}

/** Moves one photo to the front (make primary), keeping the others in order. */
export function primaryFirst(orderedIds: readonly string[], primaryId: string): string[] {
  if (!orderedIds.includes(primaryId)) throw new RangeError("not a photo of this listing");
  return [primaryId, ...orderedIds.filter((id) => id !== primaryId)];
}

/** The public URL of a listing photo (served by the API, never a storage URL). */
export function listingPhotoPath(photoId: string): string {
  return `/api/v1/listing-photos/${photoId}`;
}

/** The URL of a review photo (public only once approved; the author and admins before). */
export function reviewPhotoPath(photoId: string): string {
  return `/api/v1/review-photos/${photoId}`;
}
