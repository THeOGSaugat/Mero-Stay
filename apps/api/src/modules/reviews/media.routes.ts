import { raw, Router, type Request } from "express";
import { z } from "zod";
import type { PrismaClient } from "../../generated/prisma/client.js";
import { AppError } from "../../lib/errors.js";
import { MAX_PHOTO_BYTES, PHOTO_MIME_TYPES } from "../../lib/image-content.js";
import { idParamsSchema, uuidSchema } from "../../lib/validation.js";
import { listAmenities, amenitiesQuerySchema } from "../amenities/amenities.service.js";
import { auditContextOf } from "../audit/audit.js";
import { currentUser } from "../auth/auth-context.js";
import type { AuthMiddleware } from "../auth/auth.middleware.js";
import { sendPhoto } from "../photos/photo-file.js";
import type { ListingPhotosService } from "../photos/listing-photos.service.js";
import {
  createReviewSchema,
  listingReviewsQuerySchema,
  reviewStateForItems,
  type ReviewsService,
} from "./reviews.service.js";
import {
  serializeOwnReview,
  serializePublicReview,
  serializeReviewsPage,
} from "./reviews.serializers.js";

/**
 * Phase 15 public and customer endpoints (ADR 0021), mounted under /api/v1.
 *
 * Public (no session): the amenity checklist, a listing's reviews, listing photos of public
 * listings, approved review photos. Customer (session + CSRF on writes): review a booking item of
 * one's own trip, attach a photo, read one's own review. Photos are served by the API only: no
 * storage key or URL ever leaves it.
 */

export interface MediaRouterDeps {
  prisma: PrismaClient;
  now: () => Date;
  auth: AuthMiddleware;
  reviews: ReviewsService;
  photos: ListingPhotosService;
}

const tripItemParams = z.object({ id: uuidSchema, itemId: uuidSchema }).strict();

/** The raw image body, or 415 (anything that is not one of the photo types). */
export function photoBody(req: Request): Buffer {
  if (!Buffer.isBuffer(req.body)) {
    throw new AppError(
      415,
      "UNSUPPORTED_MEDIA_TYPE",
      "Send the image itself as image/jpeg, image/png or image/webp.",
    );
  }
  return req.body;
}

export const photoUpload = raw({ type: [...PHOTO_MIME_TYPES], limit: MAX_PHOTO_BYTES });

export function createMediaRouter({ prisma, now, auth, reviews, photos }: MediaRouterDeps): Router {
  const router = Router();

  // ------------------------------------------------------------------ public
  router.get("/amenities", async (req, res) => {
    const { listingType } = amenitiesQuerySchema.parse(req.query);
    const rows = await listAmenities(prisma, listingType);
    res.json({
      data: rows.map((a) => ({
        code: a.code,
        name: a.name,
        listingTypes: a.listingTypes.map((t) => t.listingTypeCode),
      })),
    });
  });

  router.get("/listings/:id/reviews", async (req, res) => {
    const { id } = idParamsSchema.parse(req.params);
    const query = listingReviewsQuerySchema.parse(req.query);
    const { rows, total, rating } = await reviews.listForListing(id, query);
    res.json({ ...serializeReviewsPage(rows, total, query, serializePublicReview), rating });
  });

  router.get("/listing-photos/:id", async (req, res) => {
    const { id } = idParamsSchema.parse(req.params);
    const { photo, body } = await photos.readPublic(id);
    sendPhoto(res, photo, body, "public");
  });

  // Public once approved; the author (session) and admins see it in any state.
  router.get("/review-photos/:id", auth.loadSession, async (req, res) => {
    const { id } = idParamsSchema.parse(req.params);
    const user = req.auth?.user;
    const { photo, body, isPublic } = await reviews.readPhoto(id, {
      ...(user ? { authorId: user.id } : {}),
      admin: user?.role === "ADMIN",
    });
    sendPhoto(res, photo, body, isPublic ? "public" : "private");
  });

  // ------------------------------------------------------------------ customer
  const signedIn = [auth.loadSession, auth.requireAuth, auth.requireCsrf];

  router.post("/trips/:id/items/:itemId/review", ...signedIn, async (req, res) => {
    const { id, itemId } = tripItemParams.parse(req.params);
    const input = createReviewSchema.parse(req.body ?? {});
    const review = await reviews.create(
      auditContextOf(req),
      id,
      currentUser(req).id,
      itemId,
      input,
    );
    res.status(201).json({ data: serializeOwnReview(review) });
  });

  // Which items of one's own trip can be reviewed now, and the reviews already written.
  router.get("/trips/:id/reviews", ...signedIn, async (req, res) => {
    const { id } = idParamsSchema.parse(req.params);
    const items = await prisma.bookingItem.findMany({
      where: { tripId: id, trip: { customerId: currentUser(req).id } },
      select: { id: true, status: true, voidedAt: true, startDate: true, endDate: true },
    });
    const owned = await prisma.trip.count({ where: { id, customerId: currentUser(req).id } });
    if (owned === 0) throw new AppError(404, "TRIP_NOT_FOUND", "Trip not found.");
    const states = await reviewStateForItems(prisma, items, now());
    res.json({
      data: items.map((item) => ({ itemId: item.id, ...states.get(item.id)! })),
    });
  });

  router.get("/reviews/:id", ...signedIn, async (req, res) => {
    const { id } = idParamsSchema.parse(req.params);
    res.json({ data: serializeOwnReview(await reviews.getOwn(id, currentUser(req).id)) });
  });

  router.put("/reviews/:id/photo", ...signedIn, photoUpload, async (req, res) => {
    const { id } = idParamsSchema.parse(req.params);
    const review = await reviews.uploadPhoto(
      auditContextOf(req),
      id,
      currentUser(req).id,
      photoBody(req),
      req.headers["content-type"],
    );
    res.json({ data: serializeOwnReview(review) });
  });

  return router;
}
