import { z } from "zod";
import type { Prisma, PrismaClient } from "../../generated/prisma/client.js";
import {
  MAX_AMENITIES_PER_LISTING,
  disallowedAmenities,
  effectiveAmenities,
  type AmenityRow,
} from "../../domain/amenities.js";
import { AppError } from "../../lib/errors.js";
import { recordAudit, type AuditContext } from "../audit/audit.js";

/**
 * Amenities (Phase 15, ADR 0021): the checklist per listing type is data (`amenities`,
 * `listing_type_amenities`, seeded by migration). Partners tick from their type's list; the
 * database refuses anything else (listing_amenities_allowed_chk). Search filters by them.
 */

export const amenityCodeSchema = z.string().regex(/^[a-z][a-z0-9_]{1,40}$/, {
  error: "must be an amenity code",
});

export const amenitiesQuerySchema = z
  .object({
    listingType: z
      .string()
      .regex(/^[a-z][a-z0-9_]{1,49}$/)
      .optional(),
  })
  .strict();

export const setAmenitiesSchema = z
  .object({ codes: z.array(amenityCodeSchema).max(MAX_AMENITIES_PER_LISTING) })
  .strict();

type Db = PrismaClient | Prisma.TransactionClient;

/** Active amenities, each with the listing types that may offer it (optionally one type's). */
export async function listAmenities(db: Db, listingType?: string) {
  return db.amenity.findMany({
    where: {
      isActive: true,
      ...(listingType ? { listingTypes: { some: { listingTypeCode: listingType } } } : {}),
    },
    orderBy: [{ sortOrder: "asc" }, { code: "asc" }],
    include: { listingTypes: { select: { listingTypeCode: true } } },
  });
}

/** Each listing's amenities, its parent's included (a room inherits its hotel's). */
export async function amenitiesForListings(
  db: Db,
  listings: readonly { id: string; parentId: string | null }[],
): Promise<Map<string, AmenityRow[]>> {
  const ids = [...new Set(listings.flatMap((l) => (l.parentId ? [l.id, l.parentId] : [l.id])))];
  const rows = ids.length
    ? await db.listingAmenity.findMany({
        where: { listingId: { in: ids }, amenity: { isActive: true } },
        include: { amenity: { select: { code: true, name: true, sortOrder: true } } },
      })
    : [];
  const byListing = new Map<string, AmenityRow[]>();
  for (const row of rows) {
    const list = byListing.get(row.listingId) ?? [];
    list.push(row.amenity);
    byListing.set(row.listingId, list);
  }
  return new Map(
    listings.map((l) => [
      l.id,
      effectiveAmenities(
        byListing.get(l.id) ?? [],
        l.parentId ? (byListing.get(l.parentId) ?? []) : [],
      ),
    ]),
  );
}

/** A search filter: the listing, or its parent, offers each wanted amenity. */
export function amenitiesWhere(codes: readonly string[]): Prisma.ListingWhereInput[] {
  return codes.map((code) => ({
    OR: [
      { amenities: { some: { amenityCode: code } } },
      { parent: { amenities: { some: { amenityCode: code } } } },
    ],
  }));
}

export function createAmenitiesService({ prisma }: { prisma: PrismaClient }) {
  /** The partner's own listing's amenities (its own ticks, not the parent's). */
  async function ownSelection(providerId: string, listingId: string) {
    const listing = await prisma.listing.findFirst({
      where: { id: listingId, providerId },
      select: { id: true, listingTypeCode: true },
    });
    if (!listing) throw new AppError(404, "LISTING_NOT_FOUND", "Listing not found.");
    const [allowed, selected] = await Promise.all([
      listAmenities(prisma, listing.listingTypeCode),
      prisma.listingAmenity.findMany({
        where: { listingId },
        select: { amenityCode: true },
      }),
    ]);
    return { allowed, selected: selected.map((s) => s.amenityCode) };
  }

  /** Replaces a listing's ticks with `codes` (all must be offered for its type). Audited. */
  async function setForListing(
    ctx: AuditContext,
    providerId: string,
    listingId: string,
    codes: readonly string[],
  ) {
    const wanted = [...new Set(codes)];
    await prisma.$transaction(async (tx) => {
      const listing = await tx.listing.findFirst({
        where: { id: listingId, providerId },
        select: { id: true, listingTypeCode: true },
      });
      if (!listing) throw new AppError(404, "LISTING_NOT_FOUND", "Listing not found.");
      const allowed = (await listAmenities(tx, listing.listingTypeCode)).map((a) => a.code);
      const refused = disallowedAmenities(wanted, allowed);
      if (refused.length > 0) {
        throw new AppError(
          422,
          "AMENITY_NOT_ALLOWED",
          "Some amenities are not offered for this kind of listing.",
          { codes: refused, allowed },
        );
      }
      const before = await tx.listingAmenity.findMany({
        where: { listingId },
        select: { amenityCode: true },
      });
      await tx.listingAmenity.deleteMany({ where: { listingId } });
      if (wanted.length > 0) {
        await tx.listingAmenity.createMany({
          data: wanted.map((amenityCode) => ({ listingId, amenityCode })),
        });
      }
      await recordAudit(tx, ctx, {
        action: "listing.amenities.set",
        entityType: "listing",
        entityId: listingId,
        before: { amenities: before.map((b) => b.amenityCode).sort() },
        after: { amenities: [...wanted].sort() },
      });
    });
    return ownSelection(providerId, listingId);
  }

  return { ownSelection, setForListing };
}

export type AmenitiesService = ReturnType<typeof createAmenitiesService>;

export function serializeAmenity(a: { code: string; name: string }) {
  return { code: a.code, name: a.name };
}
