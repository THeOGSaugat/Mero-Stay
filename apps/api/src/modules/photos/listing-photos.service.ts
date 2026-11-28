import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ListingPhoto, Prisma, PrismaClient } from "../../generated/prisma/client.js";
import {
  MAX_PHOTOS_PER_LISTING,
  nextPhotoPosition,
  planPhotoOrder,
  primaryFirst,
} from "../../domain/photos.js";
import { AppError } from "../../lib/errors.js";
import { preparePhoto } from "../../lib/image-content.js";
import { listingPhotoStorageKey, type DocumentStorage } from "../../lib/storage/index.js";
import { uuidSchema } from "../../lib/validation.js";
import { recordAudit, type AuditContext } from "../audit/audit.js";
import { publiclyVisibleWhere } from "../listings/listings.repository.js";

/**
 * Partner listing photos (Phase 15, ADR 0021) on the Phase 10 storage abstraction (local disk in
 * development, tests and CI; S3-compatible in production; the same private bucket as documents).
 *
 * - Upload: the image itself (JPEG/PNG/WebP, ≤ 5 MB), type from the bytes, metadata stripped, a
 *   server-generated key. Up to 20 per listing, appended to the gallery.
 * - Access: PUBLIC while the listing is public (approved, verified provider, active type), served
 *   by the API at /api/v1/listing-photos/:id (no storage URL is ever exposed); otherwise only the
 *   owning partner and admins see it.
 * - Order: position 0 is the primary photo; the partner sends the full order, or makes one primary.
 * - Removal: the owner deletes, an admin removes with a reason (audited). The row stays as a
 *   tombstone (REMOVED) and the stored object is deleted.
 */

export const photoOrderSchema = z
  .object({ photoIds: z.array(uuidSchema).min(1).max(MAX_PHOTOS_PER_LISTING) })
  .strict();
export const removePhotoSchema = z.object({ reason: z.string().trim().min(3).max(500) }).strict();

const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 } as const;
const photoNotFound = () => new AppError(404, "PHOTO_NOT_FOUND", "Photo not found.");
const listingNotFound = () => new AppError(404, "LISTING_NOT_FOUND", "Listing not found.");

type Db = PrismaClient | Prisma.TransactionClient;

/** Each listing's primary photo (lowest position), falling back to its parent's (a room → hotel). */
export async function primaryPhotos(
  db: Db,
  listings: readonly { id: string; parentId: string | null }[],
): Promise<Map<string, ListingPhoto | null>> {
  const ids = [...new Set(listings.flatMap((l) => (l.parentId ? [l.id, l.parentId] : [l.id])))];
  const rows = ids.length
    ? await db.listingPhoto.findMany({
        where: { listingId: { in: ids }, status: "ACTIVE" },
        orderBy: [{ position: "asc" }],
      })
    : [];
  const first = new Map<string, ListingPhoto>();
  for (const row of rows) if (!first.has(row.listingId)) first.set(row.listingId, row);
  return new Map(
    listings.map((l) => [
      l.id,
      first.get(l.id) ?? (l.parentId ? (first.get(l.parentId) ?? null) : null),
    ]),
  );
}

export async function galleryOf(db: Db, listingId: string): Promise<ListingPhoto[]> {
  return db.listingPhoto.findMany({
    where: { listingId, status: "ACTIVE" },
    orderBy: [{ position: "asc" }],
  });
}

export function createListingPhotosService({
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

  async function lockOwnListing(
    tx: Prisma.TransactionClient,
    listingId: string,
    providerId?: string,
  ) {
    const rows = providerId
      ? await tx.$queryRaw<{ id: string }[]>`
          SELECT id::text AS id FROM listings
          WHERE id = ${listingId}::uuid AND provider_id = ${providerId}::uuid FOR UPDATE`
      : await tx.$queryRaw<{ id: string }[]>`
          SELECT id::text AS id FROM listings WHERE id = ${listingId}::uuid FOR UPDATE`;
    if (rows.length !== 1) throw listingNotFound();
  }

  async function list(providerId: string, listingId: string) {
    const listing = await prisma.listing.findFirst({ where: { id: listingId, providerId } });
    if (!listing) throw listingNotFound();
    return galleryOf(prisma, listingId);
  }

  /** Stores the image, then records it at the end of the gallery (the object is removed on failure). */
  async function upload(
    ctx: AuditContext,
    providerId: string,
    listingId: string,
    body: Buffer,
    contentType: string | undefined,
  ): Promise<ListingPhoto> {
    const owned = await prisma.listing.findFirst({ where: { id: listingId, providerId } });
    if (!owned) throw listingNotFound();
    const prepared = preparePhoto(body, contentType);
    if (!prepared.ok) throw new AppError(422, prepared.code, prepared.message);
    const id = randomUUID();
    const key = listingPhotoStorageKey(listingId, id);
    await store().put(key, prepared.bytes, prepared.type);
    try {
      return await prisma.$transaction(async (tx) => {
        await lockOwnListing(tx, listingId, providerId);
        const active = await galleryOf(tx, listingId);
        if (active.length >= MAX_PHOTOS_PER_LISTING) {
          throw new AppError(
            409,
            "PHOTO_LIMIT_REACHED",
            `A listing can have at most ${MAX_PHOTOS_PER_LISTING} photos.`,
          );
        }
        const photo = await tx.listingPhoto.create({
          data: {
            id,
            listingId,
            storageKey: key,
            mimeType: prepared.type,
            sizeBytes: prepared.bytes.length,
            position: nextPhotoPosition(active.map((p) => p.position)),
            uploadedById: ctx.actorUserId,
          },
        });
        await recordAudit(tx, ctx, {
          action: "listing.photo.upload",
          entityType: "listing_photo",
          entityId: id,
          after: {
            listingId,
            mimeType: photo.mimeType,
            sizeBytes: photo.sizeBytes,
            position: photo.position,
          },
        });
        return photo;
      }, TX_OPTIONS);
    } catch (err) {
      await store()
        .delete(key)
        .catch(() => undefined);
      throw err;
    }
  }

  /** Sets the gallery order (every active photo exactly once; the first is primary). */
  async function reorder(
    ctx: AuditContext,
    providerId: string,
    listingId: string,
    photoIds: readonly string[],
  ): Promise<ListingPhoto[]> {
    return prisma.$transaction(async (tx) => {
      await lockOwnListing(tx, listingId, providerId);
      const active = await galleryOf(tx, listingId);
      const plan = planPhotoOrder(
        active.map((p) => p.id),
        photoIds,
      );
      if (!plan.ok) throw new AppError(422, "PHOTO_ORDER_INVALID", plan.problem);
      // Two steps, so the one-photo-per-position index never sees a clash mid-way.
      for (const { id, position } of plan.positions) {
        await tx.listingPhoto.update({ where: { id }, data: { position: position + 50 } });
      }
      for (const { id, position } of plan.positions) {
        await tx.listingPhoto.update({ where: { id }, data: { position } });
      }
      await recordAudit(tx, ctx, {
        action: "listing.photo.reorder",
        entityType: "listing",
        entityId: listingId,
        before: { order: active.map((p) => p.id) },
        after: { order: [...photoIds] },
      });
      return galleryOf(tx, listingId);
    }, TX_OPTIONS);
  }

  /** Moves one photo to the front of the gallery. */
  async function makePrimary(
    ctx: AuditContext,
    providerId: string,
    listingId: string,
    photoId: string,
  ): Promise<ListingPhoto[]> {
    const active = await list(providerId, listingId);
    if (!active.some((p) => p.id === photoId)) throw photoNotFound();
    return reorder(
      ctx,
      providerId,
      listingId,
      primaryFirst(
        active.map((p) => p.id),
        photoId,
      ),
    );
  }

  /**
   * Tombstones a photo and deletes its object: the owning partner (providerId given) or an admin
   * (with a reason). Again: no change.
   */
  async function remove(
    ctx: AuditContext,
    photoId: string,
    options: { providerId?: string; reason?: string },
  ): Promise<{ changed: boolean; objectRemoved: boolean }> {
    const result = await prisma.$transaction(async (tx) => {
      const photo = await tx.listingPhoto.findUnique({
        where: { id: photoId },
        include: { listing: { select: { providerId: true } } },
      });
      if (!photo || (options.providerId && photo.listing.providerId !== options.providerId)) {
        throw photoNotFound();
      }
      if (photo.status === "REMOVED") return { changed: false, key: null };
      await tx.listingPhoto.update({
        where: { id: photoId },
        data: {
          status: "REMOVED",
          removedAt: now(),
          removedById: ctx.actorUserId,
          removalReason: options.reason ?? null,
        },
      });
      await recordAudit(tx, ctx, {
        action: options.providerId ? "listing.photo.delete" : "listing.photo.remove",
        entityType: "listing_photo",
        entityId: photoId,
        before: { status: "ACTIVE", listingId: photo.listingId, position: photo.position },
        after: { status: "REMOVED", ...(options.reason ? { reason: options.reason } : {}) },
      });
      return { changed: true, key: photo.storageKey };
    }, TX_OPTIONS);
    if (!result.key) return { changed: false, objectRemoved: true };
    const objectRemoved = await store()
      .delete(result.key)
      .then(() => true)
      .catch(() => false);
    return { changed: result.changed, objectRemoved };
  }

  /** Public: an active photo of a publicly visible listing; anything else is a 404. */
  async function readPublic(photoId: string): Promise<{ photo: ListingPhoto; body: Buffer }> {
    const photo = await prisma.listingPhoto.findFirst({
      where: { id: photoId, status: "ACTIVE", listing: publiclyVisibleWhere },
    });
    if (!photo) throw photoNotFound();
    return readObject(photo);
  }

  /** The owning partner (any listing status) or an admin (no providerId). */
  async function readPrivate(
    photoId: string,
    providerId?: string,
  ): Promise<{ photo: ListingPhoto; body: Buffer }> {
    const photo = await prisma.listingPhoto.findFirst({
      where: { id: photoId, status: "ACTIVE", ...(providerId ? { listing: { providerId } } : {}) },
    });
    if (!photo) throw photoNotFound();
    return readObject(photo);
  }

  async function readObject(photo: ListingPhoto) {
    const body = await store().get(photo.storageKey);
    if (!body) throw new AppError(404, "PHOTO_FILE_NOT_FOUND", "The photo's file is missing.");
    return { photo, body };
  }

  /** Admin: a listing's gallery (any listing status). */
  async function adminGallery(listingId: string) {
    const listing = await prisma.listing.findUnique({ where: { id: listingId } });
    if (!listing) throw listingNotFound();
    return galleryOf(prisma, listingId);
  }

  return { list, upload, reorder, makePrimary, remove, readPublic, readPrivate, adminGallery };
}

export type ListingPhotosService = ReturnType<typeof createListingPhotosService>;

/** A photo in API responses: an id, the URL to fetch it and its place; never the storage key. */
export function serializePhoto(photo: ListingPhoto, url: (id: string) => string) {
  return {
    id: photo.id,
    url: url(photo.id),
    position: photo.position,
    mimeType: photo.mimeType,
    sizeBytes: photo.sizeBytes,
    createdAt: photo.createdAt.toISOString(),
  };
}
