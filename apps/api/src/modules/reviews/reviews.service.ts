import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Prisma, PrismaClient, ReviewPhoto } from "../../generated/prisma/client.js";
import { fromDbDate, todayInKathmandu } from "../../domain/dates.js";
import {
  MAX_RATING,
  MAX_REVIEW_BODY,
  MAX_REVIEW_TITLE,
  MIN_RATING,
  ratingSummary,
  reviewEligibility,
  type ReviewRefusal,
} from "../../domain/reviews.js";
import { inspectDatabaseError } from "../../lib/database-errors.js";
import { AppError } from "../../lib/errors.js";
import { preparePhoto } from "../../lib/image-content.js";
import { paginationShape, skipTake } from "../../lib/pagination.js";
import { reviewPhotoStorageKey, type DocumentStorage } from "../../lib/storage/index.js";
import { uuidSchema } from "../../lib/validation.js";
import { recordAudit, type AuditContext } from "../audit/audit.js";
import { publiclyVisibleWhere } from "../listings/listings.repository.js";
import { lockTrip } from "../trips/trips.repository.js";

/**
 * Reviews (Phase 15, ADR 0021).
 *
 * - **Who and when** (owner decision 2026-11-28): the trip's own customer, for a booking item whose
 *   service is over in Nepal time and that was neither cancelled nor voided. One per item.
 *   Rechecked by the database (reviews_guard).
 * - **Content:** 1–5 stars, an optional title (≤ 120) and text (≤ 2000). A review never changes
 *   after it is posted.
 * - **Auto-published.** An admin can hide one with a reason (audited; HIDDEN is final). Hidden
 *   reviews leave the public list and the rating at once: the rating is computed from PUBLISHED
 *   reviews when read, never stored.
 * - **Photo:** one optional image per review (JPEG/PNG/WebP ≤ 5 MB, metadata stripped, the Phase
 *   10 storage). Private (the author and admins) until an admin approves it (owner decision); a
 *   rejected photo stays private.
 * - **Partners** read their listings' reviews; they cannot change or hide them.
 * - **Public names:** first name and last initial only.
 */

export const createReviewSchema = z
  .object({
    rating: z.number().int().min(MIN_RATING).max(MAX_RATING),
    title: z.string().trim().min(1).max(MAX_REVIEW_TITLE).optional(),
    body: z.string().trim().min(1).max(MAX_REVIEW_BODY).optional(),
  })
  .strict();

export const listingReviewsQuerySchema = z.object({ ...paginationShape }).strict();
export const adminReviewsQuerySchema = z
  .object({
    ...paginationShape,
    status: z.enum(["PUBLISHED", "HIDDEN"]).optional(),
    listingId: uuidSchema.optional(),
  })
  .strict();
export const reviewPhotosQuerySchema = z
  .object({
    ...paginationShape,
    status: z.enum(["PENDING", "APPROVED", "REJECTED"]).default("PENDING"),
  })
  .strict();
export const hideReviewSchema = z.object({ reason: z.string().trim().min(3).max(500) }).strict();
export const rejectPhotoSchema = z.object({ note: z.string().trim().min(3).max(500) }).strict();

const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 } as const;
const reviewNotFound = () => new AppError(404, "REVIEW_NOT_FOUND", "Review not found.");
const photoNotFound = () => new AppError(404, "PHOTO_NOT_FOUND", "Photo not found.");

const REFUSAL_MESSAGES: Record<ReviewRefusal, string> = {
  ALREADY_REVIEWED: "You have already reviewed this booking.",
  NOT_REVIEWABLE_STATUS: "Only bookings that took place can be reviewed.",
  SERVICE_NOT_OVER: "You can review this booking once it is over.",
};

export const REVIEW_INCLUDE = {
  author: { select: { fullName: true } },
  listing: { select: { id: true, title: true } },
  provider: { select: { id: true, displayName: true } },
  photo: true,
  bookingItem: {
    select: { startDate: true, endDate: true, trip: { select: { reference: true } } },
  },
} as const satisfies Prisma.ReviewInclude;

export type ReviewRow = Prisma.ReviewGetPayload<{ include: typeof REVIEW_INCLUDE }>;

type Db = PrismaClient | Prisma.TransactionClient;

/** Each listing's rating from its PUBLISHED reviews (computed now, so a hide shows at once). */
export async function ratingsForListings(
  db: Db,
  listingIds: readonly string[],
): Promise<Map<string, { count: number; average: string | null }>> {
  const rows = listingIds.length
    ? await db.review.groupBy({
        by: ["listingId"],
        where: { listingId: { in: [...listingIds] }, status: "PUBLISHED" },
        _count: { _all: true },
        _sum: { rating: true },
      })
    : [];
  const byId = new Map(
    rows.map((r) => [r.listingId, ratingSummary(r._count._all, r._sum.rating ?? 0)]),
  );
  return new Map(listingIds.map((id) => [id, byId.get(id) ?? { count: 0, average: null }]));
}

/** Whether each of these items can be reviewed now by its trip's customer (for trip views). */
export async function reviewStateForItems(
  db: Db,
  items: readonly {
    id: string;
    status: string;
    voidedAt: Date | null;
    startDate: Date;
    endDate: Date | null;
  }[],
  now: Date,
): Promise<
  Map<
    string,
    { reviewable: boolean; review: { id: string; rating: number; status: string } | null }
  >
> {
  const reviews = items.length
    ? await db.review.findMany({
        where: { bookingItemId: { in: items.map((i) => i.id) } },
        select: { id: true, rating: true, status: true, bookingItemId: true },
      })
    : [];
  const byItem = new Map(reviews.map((r) => [r.bookingItemId, r]));
  const today = todayInKathmandu(now);
  return new Map(
    items.map((item) => {
      const review = byItem.get(item.id) ?? null;
      const eligible = reviewEligibility(
        {
          status: item.status,
          voided: item.voidedAt !== null,
          startDate: fromDbDate(item.startDate),
          endDate: item.endDate ? fromDbDate(item.endDate) : null,
          hasReview: review !== null,
        },
        today,
      );
      return [
        item.id,
        {
          reviewable: eligible.ok,
          review: review ? { id: review.id, rating: review.rating, status: review.status } : null,
        },
      ];
    }),
  );
}

export function createReviewsService({
  prisma,
  storage,
  now,
}: {
  prisma: PrismaClient;
  storage?: DocumentStorage;
  now: () => Date;
}) {
  function store(): DocumentStorage {
    if (!storage)
      throw new AppError(503, "STORAGE_UNAVAILABLE", "Photo storage is not configured.");
    return storage;
  }

  async function getRow(db: Db, id: string): Promise<ReviewRow> {
    const row = await db.review.findUnique({ where: { id }, include: REVIEW_INCLUDE });
    if (!row) throw reviewNotFound();
    return row;
  }

  /** The customer reviews one of their own items (another customer's trip or item is a 404). */
  async function create(
    ctx: AuditContext,
    tripId: string,
    ownerId: string,
    itemId: string,
    input: z.infer<typeof createReviewSchema>,
  ): Promise<ReviewRow> {
    const id = await prisma.$transaction(async (tx) => {
      if (!(await lockTrip(tx, tripId, ownerId))) {
        throw new AppError(404, "TRIP_NOT_FOUND", "Trip not found.");
      }
      const item = await tx.bookingItem.findFirst({
        where: { id: itemId, tripId },
        include: { review: { select: { id: true } } },
      });
      if (!item) throw new AppError(404, "ITEM_NOT_FOUND", "Booking item not found in this trip.");
      const decision = reviewEligibility(
        {
          status: item.status,
          voided: item.voidedAt !== null,
          startDate: fromDbDate(item.startDate),
          endDate: item.endDate ? fromDbDate(item.endDate) : null,
          hasReview: item.review !== null,
        },
        todayInKathmandu(now()),
      );
      if (!decision.ok) {
        throw new AppError(409, `REVIEW_${decision.refusal}`, REFUSAL_MESSAGES[decision.refusal], {
          itemId,
        });
      }
      const review = await tx.review.create({
        data: {
          bookingItemId: item.id,
          authorId: ownerId,
          listingId: item.listingId,
          providerId: item.providerId,
          rating: input.rating,
          title: input.title ?? null,
          body: input.body ?? null,
        },
      });
      await recordAudit(tx, ctx, {
        action: "review.create",
        entityType: "review",
        entityId: review.id,
        after: { bookingItemId: item.id, listingId: item.listingId, rating: review.rating },
      });
      return review.id;
    }, TX_OPTIONS);
    return getRow(prisma, id);
  }

  /** The author attaches one photo (stored, metadata stripped, PENDING until an admin approves). */
  async function uploadPhoto(
    ctx: AuditContext,
    reviewId: string,
    authorId: string,
    body: Buffer,
    contentType: string | undefined,
  ): Promise<ReviewRow> {
    const review = await prisma.review.findFirst({
      where: { id: reviewId, authorId },
      include: { photo: { select: { id: true } } },
    });
    if (!review) throw reviewNotFound();
    if (review.photo) {
      throw new AppError(409, "REVIEW_PHOTO_EXISTS", "This review already has a photo.");
    }
    const prepared = preparePhoto(body, contentType);
    if (!prepared.ok) throw new AppError(422, prepared.code, prepared.message);
    const photoId = randomUUID();
    const key = reviewPhotoStorageKey(reviewId, photoId);
    await store().put(key, prepared.bytes, prepared.type);
    try {
      await prisma.$transaction(async (tx) => {
        await tx.reviewPhoto.create({
          data: {
            id: photoId,
            reviewId,
            storageKey: key,
            mimeType: prepared.type,
            sizeBytes: prepared.bytes.length,
          },
        });
        await recordAudit(tx, ctx, {
          action: "review.photo.upload",
          entityType: "review_photo",
          entityId: photoId,
          after: {
            reviewId,
            mimeType: prepared.type,
            sizeBytes: prepared.bytes.length,
            status: "PENDING",
          },
        });
      }, TX_OPTIONS);
    } catch (err) {
      await store()
        .delete(key)
        .catch(() => undefined);
      // A concurrent second upload loses on the unique review_id: same answer as above.
      if (inspectDatabaseError(err)?.sqlState === "23505") {
        throw new AppError(409, "REVIEW_PHOTO_EXISTS", "This review already has a photo.");
      }
      throw err;
    }
    return getRow(prisma, reviewId);
  }

  /** Public reviews of a public listing, newest first, with its rating. */
  async function listForListing(
    listingId: string,
    query: z.infer<typeof listingReviewsQuerySchema>,
  ) {
    const listing = await prisma.listing.findFirst({
      where: { id: listingId, ...publiclyVisibleWhere },
      select: { id: true },
    });
    if (!listing) throw new AppError(404, "LISTING_NOT_FOUND", "Listing not found.");
    const where = { listingId, status: "PUBLISHED" as const };
    const [rows, total, ratings] = await Promise.all([
      prisma.review.findMany({
        where,
        include: REVIEW_INCLUDE,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        ...skipTake(query),
      }),
      prisma.review.count({ where }),
      ratingsForListings(prisma, [listingId]),
    ]);
    return { rows, total, rating: ratings.get(listingId)! };
  }

  /** A partner's reviews across its listings (read-only). */
  async function listForProvider(
    providerId: string,
    query: z.infer<typeof listingReviewsQuerySchema>,
  ) {
    const where = { providerId };
    const [rows, total] = await Promise.all([
      prisma.review.findMany({
        where,
        include: REVIEW_INCLUDE,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        ...skipTake(query),
      }),
      prisma.review.count({ where }),
    ]);
    return { rows, total };
  }

  async function listForAdmin(query: z.infer<typeof adminReviewsQuerySchema>) {
    const where: Prisma.ReviewWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.listingId ? { listingId: query.listingId } : {}),
    };
    const [rows, total] = await Promise.all([
      prisma.review.findMany({
        where,
        include: REVIEW_INCLUDE,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        ...skipTake(query),
      }),
      prisma.review.count({ where }),
    ]);
    return { rows, total };
  }

  /** Admin hides a review (with a reason, audited). Again: no change. */
  async function hide(ctx: AuditContext, id: string, reason: string) {
    const changed = await prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ id: string }[]>`
        SELECT id::text AS id FROM reviews WHERE id = ${id}::uuid FOR UPDATE`;
      if (rows.length !== 1) throw reviewNotFound();
      const review = await tx.review.findUniqueOrThrow({ where: { id } });
      if (review.status === "HIDDEN") return false;
      await tx.review.update({
        where: { id },
        data: {
          status: "HIDDEN",
          hiddenAt: now(),
          hiddenById: ctx.actorUserId,
          hiddenReason: reason,
        },
      });
      await recordAudit(tx, ctx, {
        action: "review.hide",
        entityType: "review",
        entityId: id,
        before: { status: "PUBLISHED" },
        after: { status: "HIDDEN", reason },
      });
      return true;
    }, TX_OPTIONS);
    return { review: await getRow(prisma, id), changed };
  }

  async function listPhotos(query: z.infer<typeof reviewPhotosQuerySchema>) {
    const where = { status: query.status };
    const [rows, total] = await Promise.all([
      prisma.reviewPhoto.findMany({
        where,
        include: { review: { include: REVIEW_INCLUDE } },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        ...skipTake(query),
      }),
      prisma.reviewPhoto.count({ where }),
    ]);
    return { rows, total };
  }

  /** Admin approves (public from now on, while the review is published) or rejects a photo. */
  async function decidePhoto(
    ctx: AuditContext,
    photoId: string,
    decision: "APPROVED" | "REJECTED",
    note?: string,
  ) {
    const changed = await prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ id: string }[]>`
        SELECT id::text AS id FROM review_photos WHERE id = ${photoId}::uuid FOR UPDATE`;
      if (rows.length !== 1) throw photoNotFound();
      const photo = await tx.reviewPhoto.findUniqueOrThrow({ where: { id: photoId } });
      if (photo.status === decision) return false;
      if (photo.status !== "PENDING") {
        throw new AppError(
          409,
          "REVIEW_PHOTO_DECIDED",
          `This photo was already ${photo.status.toLowerCase()}.`,
        );
      }
      await tx.reviewPhoto.update({
        where: { id: photoId },
        data: {
          status: decision,
          decidedAt: now(),
          decidedById: ctx.actorUserId,
          decisionNote: note ?? null,
        },
      });
      await recordAudit(tx, ctx, {
        action: decision === "APPROVED" ? "review.photo.approve" : "review.photo.reject",
        entityType: "review_photo",
        entityId: photoId,
        before: { status: "PENDING" },
        after: { status: decision, ...(note ? { note } : {}) },
      });
      return true;
    }, TX_OPTIONS);
    const photo = await prisma.reviewPhoto.findUniqueOrThrow({
      where: { id: photoId },
      include: { review: { include: REVIEW_INCLUDE } },
    });
    return { photo, changed };
  }

  /**
   * A review photo's bytes. Public: approved, its review published, its listing public. The author
   * (authorId) or an admin (admin: true) can see it in any state.
   */
  async function readPhoto(
    photoId: string,
    viewer: { authorId?: string; admin?: boolean },
  ): Promise<{ photo: ReviewPhoto; body: Buffer; isPublic: boolean }> {
    const photo = await prisma.reviewPhoto.findUnique({
      where: { id: photoId },
      include: {
        review: { select: { authorId: true, status: true, listing: { select: { status: true } } } },
      },
    });
    if (!photo) throw photoNotFound();
    const isPublic =
      photo.status === "APPROVED" &&
      photo.review.status === "PUBLISHED" &&
      (await prisma.listing.count({
        where: { reviews: { some: { id: photo.reviewId } }, ...publiclyVisibleWhere },
      })) > 0;
    const allowed = isPublic || viewer.admin === true || viewer.authorId === photo.review.authorId;
    if (!allowed) throw photoNotFound();
    const body = await store().get(photo.storageKey);
    if (!body) throw new AppError(404, "PHOTO_FILE_NOT_FOUND", "The photo's file is missing.");
    return { photo, body, isPublic };
  }

  /** The caller's own review (for the trip page and the photo upload), or 404. */
  async function getOwn(reviewId: string, authorId: string): Promise<ReviewRow> {
    const row = await prisma.review.findFirst({
      where: { id: reviewId, authorId },
      include: REVIEW_INCLUDE,
    });
    if (!row) throw reviewNotFound();
    return row;
  }

  return {
    create,
    uploadPhoto,
    listForListing,
    listForProvider,
    listForAdmin,
    hide,
    listPhotos,
    decidePhoto,
    readPhoto,
    getOwn,
  };
}

export type ReviewsService = ReturnType<typeof createReviewsService>;
