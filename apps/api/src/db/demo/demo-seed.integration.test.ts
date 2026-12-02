import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createPrismaClient } from "../../lib/prisma.js";
import { testStorage } from "../../testing/document-upload.js";
import { createPastBooking } from "../../testing/past-booking.js";
import { resolveTestDatabase } from "../../testing/test-database.js";
import { loadDemoData } from "./demo-data.js";
import { DemoResetBlocked, resetDemoData } from "./reset-demo.js";
import { seedDemoData } from "./seed-demo.js";

/**
 * The demo seed and its reset against a real database. LOCAL databases only (CI and disposable
 * ones): the seed makes thousands of round trips, so it is skipped on a hosted test database.
 */

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const url = resolveTestDatabase().pooledUrl;
const local = ["localhost", "127.0.0.1"].includes(new URL(url).hostname);

describe.skipIf(!local)("demo seed and reset", () => {
  const prisma = createPrismaClient(url);
  const { storage } = testStorage();
  const data = loadDemoData();
  const emails = data.accounts.map((a) => a.email);
  let locationsBefore: string[] = [];

  const counts = async () => ({
    users: await prisma.user.count(),
    providers: await prisma.provider.count(),
    listings: await prisma.listing.count(),
    photos: await prisma.listingPhoto.count(),
    slots: await prisma.inventorySlot.count(),
    trips: await prisma.trip.count(),
    items: await prisma.bookingItem.count(),
    payments: await prisma.payment.count(),
    reviews: await prisma.review.count(),
    invoices: await prisma.providerInvoice.count(),
    payouts: await prisma.payout.count(),
    documents: await prisma.providerDocument.count(),
    audit: await prisma.auditLog.count(),
  });
  const disabledTriggers = async () =>
    (
      await prisma.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_trigger WHERE tgenabled = 'D'`
    )[0]!.n;

  let before: Awaited<ReturnType<typeof counts>>;

  beforeAll(async () => {
    locationsBefore = (await prisma.location.findMany({ select: { id: true } })).map((l) => l.id);
    before = await counts();
  });

  afterAll(async () => {
    // Leave the shared test database as it was found (locations are kept by a reset).
    await resetDemoData({ prisma, storage, data });
    for (let pass = 0; pass < 6; pass++) {
      await prisma.location.deleteMany({
        where: { id: { notIn: locationsBefore }, children: { none: {} } },
      });
    }
    await prisma.$disconnect();
  });

  it("seeds every vertical, bookings, reviews, payouts and a provider to verify", async () => {
    const summary = await seedDemoData({ prisma, storage, data });
    expect(summary.listingsByType).toEqual({
      hotel: 7,
      hotel_room: 18,
      bus_ticket: 10,
      guide_service: 8,
      tour: 7,
      activity: 7,
    });
    expect(summary).toMatchObject({
      accounts: data.accounts.length,
      providers: 5,
      pendingProviders: 1,
      trips: data.bookings.length,
    });
    expect(summary.reviews).toBeGreaterThanOrEqual(21);
    expect(summary.payouts.PAID).toBeGreaterThanOrEqual(1);
    expect(summary.payouts.PENDING).toBeGreaterThanOrEqual(1);
    expect(summary.invoices).toBeGreaterThan(0);
    // The demo's own Khalti payment: other test files leave Khalti payments in this database too.
    const khalti = await prisma.payment.findFirstOrThrow({
      where: { gateway: "khalti", trip: { reference: "MS-DEMOANI3" } },
    });
    expect(khalti.status).toBe("SUCCEEDED");
  });

  it("running it again changes nothing", async () => {
    const first = await counts();
    await seedDemoData({ prisma, storage, data });
    expect(await counts()).toEqual(first);
  });

  it("a reset refuses, changing nothing, when someone else booked a demo listing", async () => {
    const outsider = await prisma.user.create({
      data: { email: `outsider-${Date.now()}@test.local`, fullName: "Outsider" },
    });
    const room = await prisma.listing.findFirstOrThrow({
      where: { slug: { startsWith: "demo-room-" } },
    });
    const booking = await createPastBooking(prisma, { customerId: outsider.id, listing: room });
    const seeded = await counts();
    await expect(resetDemoData({ prisma, storage, data })).rejects.toThrow(DemoResetBlocked);
    expect(await counts()).toEqual(seeded);
    expect(await disabledTriggers()).toBe(0);
    await prisma.bookingItemSlot.deleteMany({ where: { bookingItemId: booking.itemId } });
    await prisma.bookingItem.delete({ where: { id: booking.itemId } });
    await prisma.trip.delete({ where: { id: booking.tripId } });
    await prisma.user.delete({ where: { id: outsider.id } });
  });

  it("a reset removes only the demo rows, with every guard trigger back on", async () => {
    const summary = await resetDemoData({ prisma, storage, data });
    expect(summary).toMatchObject({ trips: data.bookings.length, keptAccounts: [] });
    expect(await counts()).toEqual(before);
    expect(await prisma.user.count({ where: { email: { in: emails } } })).toBe(0);
    expect(await disabledTriggers()).toBe(0);
  });

  it("the guards refuse deletes again afterwards", async () => {
    await seedDemoData({ prisma, storage, data });
    const review = await prisma.review.findFirstOrThrow();
    await expect(prisma.review.delete({ where: { id: review.id } })).rejects.toThrow(
      /reviews_kept_chk/,
    );
  });
});
