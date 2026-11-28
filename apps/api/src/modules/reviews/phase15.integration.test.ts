import { randomUUID } from "node:crypto";
import { pino } from "pino";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../../app.js";
import { inspectDatabaseError } from "../../lib/database-errors.js";
import type { ErrorResponseBody } from "../../lib/errors.js";
import { createPrismaClient } from "../../lib/prisma.js";
import { testAuthConfig } from "../../testing/auth-config.js";
import { testStorage } from "../../testing/document-upload.js";
import { createWorld, type World } from "../../testing/fixtures.js";
import { moneyBoundaryViolations } from "../../testing/json-safety.js";
import { createPastBooking } from "../../testing/past-booking.js";
import { PNG_METADATA_MARKER, pngWithText } from "../../testing/sample-images.js";
import { resolveTestDatabase } from "../../testing/test-database.js";
import { hashPassword } from "../auth/password.js";
import { simulatedPayments } from "../payments/payments.config.js";

/**
 * Phase 15 (ADR 0021): amenities (data-driven checklist per listing type, search filters), partner
 * listing photos (storage abstraction, metadata stripped, public only while the listing is public,
 * ordering, removal) and verified reviews (eligibility, one per item, auto-published, admin hide,
 * computed rating, a photo private until approved).
 */

vi.setConfig({ testTimeout: 120_000 });

const prisma = createPrismaClient(resolveTestDatabase().pooledUrl);
const { storage } = testStorage();
const app = createApp({
  logger: pino({ level: "silent" }),
  checkDatabase: () => Promise.resolve(),
  prisma,
  auth: testAuthConfig(),
  payments: simulatedPayments(),
  storage,
});
const PASSWORD = "a long test passphrase";

interface Client {
  agent: ReturnType<typeof request.agent>;
  csrf: string;
  userId: string;
  providerId?: string;
}
let world: World;
let other: World;
let customer: Client;
let customer2: Client;
let stranger: Client;
let admin: Client;
let hotelPartner: Client;
let otherPartner: Client;
const responses: unknown[] = [];

async function signUp(label: string, fullName = label): Promise<Client> {
  const agent = request.agent(app);
  const res = await agent.post("/api/v1/auth/register").send({
    email: `${label}-${randomUUID().slice(0, 8)}@test.local`,
    password: PASSWORD,
    fullName,
  });
  expect(res.status).toBe(201);
  const body = res.body as { data: { user: { id: string }; csrfToken: string } };
  return { agent, csrf: body.data.csrfToken, userId: body.data.user.id };
}

async function partnerOf(w: World, providerId: string): Promise<Client> {
  const email = `owner-${w.suffix}@test.local`;
  await prisma.user.update({
    where: { id: w.users.owner.id },
    data: { email, role: "PARTNER", passwordHash: await hashPassword(PASSWORD) },
  });
  const agent = request.agent(app);
  const res = await agent.post("/api/v1/auth/login").send({ email, password: PASSWORD });
  expect(res.status).toBe(200);
  const body = res.body as { data: { user: { id: string }; csrfToken: string } };
  return { agent, csrf: body.data.csrfToken, userId: body.data.user.id, providerId };
}

function call(
  as: Client | null,
  method: "get" | "post" | "put" | "delete",
  url: string,
  body?: object | Buffer,
  contentType?: string,
) {
  let req = as ? as.agent[method](url).set("X-CSRF-Token", as.csrf) : request(app)[method](url);
  if (as?.providerId) req = req.set("X-Provider-Id", as.providerId);
  if (contentType) req = req.set("Content-Type", contentType);
  return (body ? req.send(body) : req).then((res) => {
    if (res.type === "application/json") responses.push(res.body);
    return res;
  });
}

const dataOf = <T>(res: request.Response) => (res.body as { data: T }).data;
const codeOf = (res: request.Response) => [res.status, (res.body as ErrorResponseBody).error.code];

async function refusedBy(write: () => Promise<unknown>) {
  try {
    await write();
  } catch (err) {
    const info = inspectDatabaseError(err);
    if (info) return info;
    throw err;
  }
  throw new Error("expected the database to refuse this write");
}

interface PhotoBody {
  id: string;
  url: string;
  position: number;
}
interface ReviewBody {
  id: string;
  rating: number;
  reviewer: string;
  status?: string;
  photo: { id: string; url: string; status?: string } | null;
}

beforeAll(async () => {
  world = await createWorld(prisma);
  other = await createWorld(prisma);
  customer = await signUp("rev-customer", "Sita Kumari Rai");
  customer2 = await signUp("rev-customer2", "Ram Thapa");
  stranger = await signUp("rev-stranger");
  admin = await signUp("rev-admin");
  await prisma.user.update({ where: { id: admin.userId }, data: { role: "ADMIN" } });
  hotelPartner = await partnerOf(world, world.providers.hotelProvider.id);
  otherPartner = await partnerOf(other, other.providers.hotelProvider.id);
});

afterAll(async () => {
  await prisma.$disconnect();
});

// ---------------------------------------------------------------------------------------------
describe("amenities: a data-driven checklist per listing type", () => {
  it("lists a type's checklist from the database", async () => {
    const res = await call(null, "get", "/api/v1/amenities?listingType=hotel_room");
    const codes = dataOf<{ code: string }[]>(res).map((a) => a.code);
    expect(codes).toHaveLength(8);
    expect(codes).toContain("wifi");
    expect(codes).not.toContain("reclining_seats");
    const bus = dataOf<{ code: string }[]>(
      await call(null, "get", "/api/v1/amenities?listingType=bus_ticket"),
    ).map((a) => a.code);
    expect(bus).toContain("reclining_seats");
  });

  it("a listing ticks only its type's amenities (API and database); audited; others' listings are 404", async () => {
    const url = `/api/v1/partner/listings/${world.listings.room.id}/amenities`;
    const ok = await call(hotelPartner, "put", url, { codes: ["wifi", "pool", "wifi"] });
    expect(ok.status).toBe(200);
    expect(dataOf<{ selected: string[] }>(ok).selected.sort()).toEqual(["pool", "wifi"]);
    expect(codeOf(await call(hotelPartner, "put", url, { codes: ["reclining_seats"] }))).toEqual([
      422,
      "AMENITY_NOT_ALLOWED",
    ]);
    expect((await call(otherPartner, "put", url, { codes: ["wifi"] })).status).toBe(404);
    expect(
      await refusedBy(() =>
        prisma.listingAmenity.create({
          data: { listingId: world.listings.room.id, amenityCode: "reclining_seats" },
        }),
      ),
    ).toEqual({ sqlState: "23514", constraint: "listing_amenities_allowed_chk" });
    const audit = await prisma.auditLog.findFirst({
      where: { action: "listing.amenities.set", entityId: world.listings.room.id },
    });
    expect(audit?.after).toEqual({ amenities: ["pool", "wifi"] });
  });

  it("a room matches its own and its hotel's amenities; filters return the right subset", async () => {
    await call(
      hotelPartner,
      "put",
      `/api/v1/partner/listings/${world.listings.hotel.id}/amenities`,
      {
        codes: ["parking"],
      },
    );
    const search = (amenities: string) =>
      call(
        null,
        "get",
        `/api/v1/listings?location=${world.locations.province.slug}&amenities=${amenities}`,
      );
    const ids = async (amenities: string) =>
      dataOf<{ id: string }[]>(await search(amenities)).map((l) => l.id);
    expect(await ids("wifi")).toEqual([world.listings.room.id]);
    expect(await ids("wifi,parking")).toEqual([world.listings.room.id]); // parking from the hotel
    expect(await ids("breakfast")).toEqual([]);
    expect(await ids("wifi,breakfast")).toEqual([]);
    expect(codeOf(await search("teleporter"))).toEqual([422, "UNKNOWN_AMENITY"]);
    const card = dataOf<{ id: string; amenities: { code: string }[] }[]>(await search("wifi"))[0]!;
    expect(card.amenities.map((a) => a.code)).toEqual(["wifi", "parking", "pool"]);
    const detail = dataOf<{ amenities: { code: string; name: string }[] }>(
      await call(null, "get", `/api/v1/listings/${world.listings.room.id}`),
    );
    expect(detail.amenities.map((a) => a.name)).toEqual(["Wi-Fi", "Parking", "Swimming pool"]);
  });
});

// ---------------------------------------------------------------------------------------------
describe("listing photos: the storage abstraction, public while the listing is public", () => {
  const upload = (as: Client, listingId: string, body: Buffer, type = "image/png") =>
    call(as, "post", `/api/v1/partner/listings/${listingId}/photos`, body, type);
  let first: PhotoBody;
  const publicUrl = (id: string) => `/api/v1/listing-photos/${id}`;

  it("stores a valid image without its metadata, under a server key never sent to clients", async () => {
    const res = await upload(hotelPartner, world.listings.room.id, pngWithText());
    expect(res.status).toBe(201);
    first = dataOf<PhotoBody>(res);
    expect(first.position).toBe(0);
    const row = await prisma.listingPhoto.findUniqueOrThrow({ where: { id: first.id } });
    expect(JSON.stringify(res.body)).not.toContain(row.storageKey);
    const stored = await storage.get(row.storageKey);
    expect(stored).not.toBeNull();
    expect(stored!.toString("latin1")).not.toContain(PNG_METADATA_MARKER);
    expect(stored!.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    const audit = await prisma.auditLog.findFirst({
      where: { action: "listing.photo.upload", entityId: first.id },
    });
    expect(audit?.actorUserId).toBe(hotelPartner.userId);
  });

  it("refuses other types, a type that lies, oversized files, and other partners' listings", async () => {
    expect(
      codeOf(
        await upload(
          hotelPartner,
          world.listings.room.id,
          Buffer.from("%PDF-1.7"),
          "application/pdf",
        ),
      ),
    ).toEqual([415, "UNSUPPORTED_MEDIA_TYPE"]);
    expect(
      codeOf(
        await upload(hotelPartner, world.listings.room.id, Buffer.from("<svg/>"), "image/png"),
      ),
    ).toEqual([422, "PHOTO_TYPE_NOT_ALLOWED"]);
    expect(
      codeOf(await upload(hotelPartner, world.listings.room.id, pngWithText(), "image/jpeg")),
    ).toEqual([422, "PHOTO_TYPE_MISMATCH"]);
    expect(
      (await upload(hotelPartner, world.listings.room.id, Buffer.alloc(5 * 1024 * 1024 + 10, 1)))
        .status,
    ).toBe(413);
    expect((await upload(otherPartner, world.listings.room.id, pngWithText())).status).toBe(404);
    expect((await upload(customer, world.listings.room.id, pngWithText())).status).toBe(403);
  });

  it("is public through the API while the listing is public; a draft listing's only to its owner", async () => {
    const pub = await call(null, "get", publicUrl(first.id));
    expect(pub.status).toBe(200);
    expect(pub.headers["content-type"]).toBe("image/png");
    expect(pub.headers["cache-control"]).toMatch(/^public/);
    expect(pub.headers["x-content-type-options"]).toBe("nosniff");
    const detail = dataOf<{ photos: PhotoBody[] }>(
      await call(null, "get", `/api/v1/listings/${world.listings.room.id}`),
    );
    expect(detail.photos.map((p) => p.id)).toEqual([first.id]);
    const draft = dataOf<PhotoBody>(
      await upload(hotelPartner, world.listings.draftRoom.id, pngWithText()),
    );
    expect((await call(null, "get", `/api/v1/listing-photos/${draft.id}`)).status).toBe(404);
    expect((await call(hotelPartner, "get", draft.url)).status).toBe(200);
    expect((await call(otherPartner, "get", draft.url)).status).toBe(404);
  });

  it("orders the gallery: full order, make primary; a stale order is refused", async () => {
    const second = dataOf<PhotoBody>(
      await upload(hotelPartner, world.listings.room.id, pngWithText([200, 10, 10])),
    );
    const third = dataOf<PhotoBody>(
      await upload(hotelPartner, world.listings.room.id, pngWithText([10, 10, 200])),
    );
    expect([second.position, third.position]).toEqual([1, 2]);
    const base = `/api/v1/partner/listings/${world.listings.room.id}/photos`;
    const ordered = await call(hotelPartner, "put", `${base}/order`, {
      photoIds: [third.id, first.id, second.id],
    });
    expect(dataOf<PhotoBody[]>(ordered).map((p) => [p.id, p.position])).toEqual([
      [third.id, 0],
      [first.id, 1],
      [second.id, 2],
    ]);
    expect(
      codeOf(await call(hotelPartner, "put", `${base}/order`, { photoIds: [third.id, first.id] })),
    ).toEqual([422, "PHOTO_ORDER_INVALID"]);
    const primary = await call(hotelPartner, "post", `${base}/${second.id}/primary`);
    expect(dataOf<PhotoBody[]>(primary).map((p) => p.id)).toEqual([second.id, third.id, first.id]);
    const search = dataOf<{ id: string; photo: PhotoBody | null }[]>(
      await call(null, "get", `/api/v1/listings?location=${world.locations.province.slug}`),
    );
    expect(search.find((l) => l.id === world.listings.room.id)?.photo?.id).toBe(second.id);
  });

  it("an admin removes a photo with a reason (audited, object deleted); the owner deletes one", async () => {
    const row = await prisma.listingPhoto.findUniqueOrThrow({ where: { id: first.id } });
    expect(
      (
        await call(hotelPartner, "post", `/api/v1/admin/listing-photos/${first.id}/remove`, {
          reason: "x".repeat(5),
        })
      ).status,
    ).toBe(403);
    const removed = await call(admin, "post", `/api/v1/admin/listing-photos/${first.id}/remove`, {
      reason: "Shows a guest's face",
    });
    expect(removed.body).toMatchObject({ changed: true });
    expect((await call(null, "get", publicUrl(first.id))).status).toBe(404);
    expect(await storage.get(row.storageKey)).toBeNull();
    const audit = await prisma.auditLog.findFirst({
      where: { action: "listing.photo.remove", entityId: first.id },
    });
    expect([audit?.actorUserId, (audit?.after as { reason: string }).reason]).toEqual([
      admin.userId,
      "Shows a guest's face",
    ]);
    expect(
      (
        await call(admin, "post", `/api/v1/admin/listing-photos/${first.id}/remove`, {
          reason: "again",
        })
      ).body,
    ).toMatchObject({ changed: false });
    const gallery = dataOf<PhotoBody[]>(
      await call(hotelPartner, "get", `/api/v1/partner/listings/${world.listings.room.id}/photos`),
    );
    const last = gallery.at(-1)!;
    expect(
      (
        await call(
          hotelPartner,
          "delete",
          `/api/v1/partner/listings/${world.listings.room.id}/photos/${last.id}`,
        )
      ).status,
    ).toBe(204);
    expect(
      await refusedBy(() =>
        prisma.listingPhoto.update({ where: { id: first.id }, data: { status: "ACTIVE" } }),
      ),
    ).toEqual({ sqlState: "23514", constraint: "listing_photos_immutable_chk" });
  });
});

// ---------------------------------------------------------------------------------------------
describe("reviews: verified, auto-published, hidden only by admins", () => {
  const room = () => ({
    id: world.listings.room.id,
    providerId: world.providers.hotelProvider.id,
    listingTypeCode: "hotel_room",
    basePriceMinor: 350_000n,
    serviceChargeRateBps: 1000,
    taxRateBps: 1300,
  });
  const review = (as: Client, tripId: string, itemId: string, body: object) =>
    call(as, "post", `/api/v1/trips/${tripId}/items/${itemId}/review`, body);
  let first: { tripId: string; itemId: string };
  let firstReview: ReviewBody;
  let secondReview: ReviewBody;

  it("the customer reviews a stay once it is over; once only; bounds; not another's booking", async () => {
    first = await createPastBooking(prisma, {
      customerId: customer.userId,
      listing: room(),
      days: 2,
    });
    const states = dataOf<{ itemId: string; reviewable: boolean }[]>(
      await call(customer, "get", `/api/v1/trips/${first.tripId}/reviews`),
    );
    expect(states).toEqual([{ itemId: first.itemId, reviewable: true, review: null }]);
    expect((await review(customer, first.tripId, first.itemId, { rating: 6 })).status).toBe(400);
    expect((await review(customer, first.tripId, first.itemId, { rating: 0 })).status).toBe(400);
    expect((await review(customer, first.tripId, first.itemId, { rating: 4.5 })).status).toBe(400);
    expect(codeOf(await review(stranger, first.tripId, first.itemId, { rating: 1 }))).toEqual([
      404,
      "TRIP_NOT_FOUND",
    ]);
    const created = await review(customer, first.tripId, first.itemId, {
      rating: 5,
      title: "Lovely lake view",
      body: "Quiet, clean and friendly.",
    });
    expect(created.status).toBe(201);
    firstReview = dataOf<ReviewBody>(created);
    expect(firstReview).toMatchObject({ rating: 5, reviewer: "Sita R.", status: "PUBLISHED" });
    expect(codeOf(await review(customer, first.tripId, first.itemId, { rating: 4 }))).toEqual([
      409,
      "REVIEW_ALREADY_REVIEWED",
    ]);
    expect(
      dataOf<{ reviewable: boolean }[]>(
        await call(customer, "get", `/api/v1/trips/${first.tripId}/reviews`),
      )[0],
    ).toMatchObject({ reviewable: false, review: { id: firstReview.id, rating: 5 } });
    const audit = await prisma.auditLog.findFirst({
      where: { action: "review.create", entityId: firstReview.id },
    });
    expect(audit?.actorUserId).toBe(customer.userId);
  });

  it("not before the service is over, not for a cancelled booking (API and database)", async () => {
    const created = await call(customer, "post", "/api/v1/trips", { currency: "NPR" });
    const tripId = dataOf<{ id: string }>(created).id;
    const added = await call(customer, "post", `/api/v1/trips/${tripId}/items`, {
      listingId: world.listings.room.id,
      startDate: world.day(1),
      endDate: world.day(2),
      quantity: 1,
      paymentMethod: "pay_at_property",
    });
    const itemId = dataOf<{ items: { id: string }[] }>(added).items[0]!.id;
    await call(customer, "post", `/api/v1/trips/${tripId}/confirm`);
    expect(codeOf(await review(customer, tripId, itemId, { rating: 3 }))).toEqual([
      409,
      "REVIEW_SERVICE_NOT_OVER",
    ]);
    const item = await prisma.bookingItem.findUniqueOrThrow({ where: { id: itemId } });
    expect(
      await refusedBy(() =>
        prisma.review.create({
          data: {
            bookingItemId: itemId,
            authorId: customer.userId,
            listingId: item.listingId,
            providerId: item.providerId,
            rating: 3,
          },
        }),
      ),
    ).toEqual({ sqlState: "23514", constraint: "reviews_eligible_chk" });
    const cancelled = await createPastBooking(prisma, {
      customerId: customer.userId,
      listing: room(),
      status: "CANCELLED",
    });
    expect(
      codeOf(await review(customer, cancelled.tripId, cancelled.itemId, { rating: 3 })),
    ).toEqual([409, "REVIEW_NOT_REVIEWABLE_STATUS"]);
  });

  it("the rating is computed from published reviews: count and average (half up, one decimal)", async () => {
    const second = await createPastBooking(prisma, {
      customerId: customer2.userId,
      listing: room(),
    });
    secondReview = dataOf<ReviewBody>(
      await review(customer2, second.tripId, second.itemId, { rating: 4 }),
    );
    const list = await call(null, "get", `/api/v1/listings/${world.listings.room.id}/reviews`);
    expect((list.body as { rating: unknown }).rating).toEqual({ count: 2, average: "4.5" });
    expect(dataOf<ReviewBody[]>(list).map((r) => r.reviewer)).toEqual(["Ram T.", "Sita R."]);
    const detail = dataOf<{ rating: unknown }>(
      await call(null, "get", `/api/v1/listings/${world.listings.room.id}`),
    );
    expect(detail.rating).toEqual({ count: 2, average: "4.5" });
    const card = dataOf<{ id: string; rating: unknown }[]>(
      await call(null, "get", `/api/v1/listings?location=${world.locations.province.slug}`),
    ).find((l) => l.id === world.listings.room.id);
    expect(card?.rating).toEqual({ count: 2, average: "4.5" });
  });

  it("an admin hides a review (reason, audited): out of the list and the rating at once; final", async () => {
    for (const client of [customer, hotelPartner]) {
      expect(
        (
          await call(client, "post", `/api/v1/admin/reviews/${secondReview.id}/hide`, {
            reason: "Off topic",
          })
        ).status,
      ).toBe(403);
    }
    const hidden = await call(admin, "post", `/api/v1/admin/reviews/${secondReview.id}/hide`, {
      reason: "Abusive language",
    });
    expect(hidden.body).toMatchObject({
      changed: true,
      data: { status: "HIDDEN", hiddenReason: "Abusive language" },
    });
    expect(
      (
        await call(admin, "post", `/api/v1/admin/reviews/${secondReview.id}/hide`, {
          reason: "Again here",
        })
      ).body,
    ).toMatchObject({ changed: false });
    const list = await call(null, "get", `/api/v1/listings/${world.listings.room.id}/reviews`);
    expect((list.body as { rating: unknown }).rating).toEqual({ count: 1, average: "5.0" });
    expect(dataOf<ReviewBody[]>(list).map((r) => r.id)).toEqual([firstReview.id]);
    const audit = await prisma.auditLog.findFirst({
      where: { action: "review.hide", entityId: secondReview.id },
    });
    expect(audit?.actorUserId).toBe(admin.userId);
    expect(
      await refusedBy(() =>
        prisma.review.update({
          where: { id: secondReview.id },
          data: { status: "PUBLISHED", hiddenAt: null, hiddenById: null, hiddenReason: null },
        }),
      ),
    ).toEqual({ sqlState: "23514", constraint: "reviews_immutable_chk" });
  });

  it("partners read their own listings' reviews only, and cannot hide them", async () => {
    const own = dataOf<{ id: string; status: string; reviewer: string }[]>(
      await call(hotelPartner, "get", "/api/v1/partner/reviews"),
    );
    expect(own.map((r) => [r.id, r.status]).sort()).toEqual(
      [
        [firstReview.id, "PUBLISHED"],
        [secondReview.id, "HIDDEN"],
      ].sort(),
    );
    expect(JSON.stringify(own)).not.toMatch(/Sita Kumari|@test\.local/);
    expect(dataOf<unknown[]>(await call(otherPartner, "get", "/api/v1/partner/reviews"))).toEqual(
      [],
    );
  });

  it("a review photo is private (author, admins) until an admin approves it", async () => {
    const url = `/api/v1/reviews/${firstReview.id}/photo`;
    expect((await call(stranger, "put", url, pngWithText(), "image/png")).status).toBe(404);
    const uploaded = await call(customer, "put", url, pngWithText(), "image/png");
    expect(uploaded.status).toBe(200);
    const photo = dataOf<ReviewBody>(uploaded).photo!;
    expect(photo.status).toBe("PENDING");
    expect(codeOf(await call(customer, "put", url, pngWithText(), "image/png"))).toEqual([
      409,
      "REVIEW_PHOTO_EXISTS",
    ]);
    const stored = await prisma.reviewPhoto.findUniqueOrThrow({ where: { id: photo.id } });
    expect((await storage.get(stored.storageKey))!.toString("latin1")).not.toContain(
      PNG_METADATA_MARKER,
    );
    expect((await call(null, "get", photo.url)).status).toBe(404);
    expect((await call(stranger, "get", photo.url)).status).toBe(404);
    const own = await call(customer, "get", photo.url);
    expect([own.status, own.headers["cache-control"]]).toEqual([200, "private, no-store"]);
    expect((await call(admin, "get", photo.url)).status).toBe(200);
    const publicList = dataOf<ReviewBody[]>(
      await call(null, "get", `/api/v1/listings/${world.listings.room.id}/reviews`),
    );
    expect(publicList[0]!.photo).toBeNull();

    const queue = dataOf<{ id: string }[]>(await call(admin, "get", "/api/v1/admin/review-photos"));
    expect(queue.map((q) => q.id)).toContain(photo.id);
    expect((await call(hotelPartner, "get", "/api/v1/admin/review-photos")).status).toBe(403);
    const approved = await call(
      admin,
      "post",
      `/api/v1/admin/review-photos/${photo.id}/approve`,
      {},
    );
    expect(approved.body).toMatchObject({ changed: true, data: { status: "APPROVED" } });
    const pub = await call(null, "get", photo.url);
    expect([pub.status, pub.headers["cache-control"]]).toEqual([200, "public, max-age=300"]);
    expect(
      dataOf<ReviewBody[]>(
        await call(null, "get", `/api/v1/listings/${world.listings.room.id}/reviews`),
      )[0]!.photo,
    ).toEqual({ id: photo.id, url: photo.url });
    expect(
      codeOf(
        await call(admin, "post", `/api/v1/admin/review-photos/${photo.id}/reject`, {
          note: "Too late",
        }),
      ),
    ).toEqual([409, "REVIEW_PHOTO_DECIDED"]);
    const audit = await prisma.auditLog.findFirst({
      where: { action: "review.photo.approve", entityId: photo.id },
    });
    expect(audit?.actorUserId).toBe(admin.userId);
  });

  it("a rejected photo stays private, with the admin's note", async () => {
    const url = `/api/v1/reviews/${secondReview.id}/photo`;
    const photo = dataOf<ReviewBody>(
      await call(customer2, "put", url, pngWithText(), "image/png"),
    ).photo!;
    const rejected = await call(admin, "post", `/api/v1/admin/review-photos/${photo.id}/reject`, {
      note: "Shows another guest",
    });
    expect(rejected.body).toMatchObject({
      data: { status: "REJECTED", decisionNote: "Shows another guest" },
    });
    expect((await call(null, "get", photo.url)).status).toBe(404);
    expect((await call(customer2, "get", photo.url)).status).toBe(200);
  });
});

it("money stays a digit string with its currency in every response (ADR 0005)", () => {
  expect(moneyBoundaryViolations(responses)).toEqual([]);
});
