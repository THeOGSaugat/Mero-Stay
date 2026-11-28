/**
 * Amenities (Phase 15, ADR 0021): a fixed checklist per listing type. The lists are DATA
 * (amenities + listing_type_amenities, seeded by migration); no amenity code appears in
 * application code (guard test). Pure, unit-tested; the database re-checks the mapping.
 */

export const MAX_AMENITIES_PER_LISTING = 40;

/** Which requested codes are not offered for the listing's type (empty = all allowed). */
export function disallowedAmenities(
  requested: readonly string[],
  allowed: readonly string[],
): string[] {
  const offered = new Set(allowed);
  return [...new Set(requested)].filter((code) => !offered.has(code));
}

export interface AmenityRow {
  code: string;
  name: string;
  sortOrder: number;
}

/**
 * What a listing shows and is matched on: its own amenities plus its parent's (a room inherits its
 * hotel's Wi-Fi or parking), each once, in checklist order.
 */
export function effectiveAmenities(
  own: readonly AmenityRow[],
  parent: readonly AmenityRow[] = [],
): AmenityRow[] {
  const byCode = new Map<string, AmenityRow>();
  for (const row of [...own, ...parent]) if (!byCode.has(row.code)) byCode.set(row.code, row);
  return [...byCode.values()].sort(
    (a, b) => a.sortOrder - b.sortOrder || a.code.localeCompare(b.code),
  );
}

/** A search filter: the listing (with its parent's) offers every requested amenity. */
export function offersAll(offered: readonly string[], wanted: readonly string[]): boolean {
  const set = new Set(offered);
  return wanted.every((code) => set.has(code));
}
