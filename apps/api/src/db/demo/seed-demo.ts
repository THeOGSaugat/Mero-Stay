import { readFile } from "node:fs/promises";
import type { PrismaClient } from "../../generated/prisma/client.js";
import { addDays, todayInKathmandu, toDbDate, fromDbDate } from "../../domain/dates.js";
import { lastServiceDate, payoutPeriod } from "../../domain/payouts.js";
import { createGateways } from "../../lib/payment-gateways/index.js";
import type { DocumentStorage } from "../../lib/storage/index.js";
import { createAmenitiesService } from "../../modules/amenities/amenities.service.js";
import type { AuditContext } from "../../modules/audit/audit.js";
import { hashPassword } from "../../modules/auth/password.js";
import { newPasswordSchema } from "../../modules/auth/auth.schemas.js";
import { createProviderBookingsService } from "../../modules/bookings/provider-bookings.service.js";
import { createCancellationPoliciesService } from "../../modules/cancellation-policies/cancellation-policies.service.js";
import { createPolicyBodySchema } from "../../modules/cancellation-policies/cancellation-policies.schemas.js";
import { createListingManagementService } from "../../modules/listings/listing-management.service.js";
import { createListingBodySchema } from "../../modules/listings/listing-management.schemas.js";
import { createModerationService } from "../../modules/moderation/moderation.service.js";
import { createPaymentsService } from "../../modules/payments/payments.service.js";
import { confirmPaymentBodySchema } from "../../modules/payments/payments.schemas.js";
import { createPayoutsService, refreshPayoutSums } from "../../modules/payouts/payouts.service.js";
import { createListingPhotosService } from "../../modules/photos/listing-photos.service.js";
import {
  documentBodySchema,
  onboardingBodySchema,
} from "../../modules/providers/providers.schemas.js";
import { createProvidersService } from "../../modules/providers/providers.service.js";
import { createReviewsService } from "../../modules/reviews/reviews.service.js";
import { createTripsService } from "../../modules/trips/trips.service.js";
import { addItemBodySchema } from "../../modules/trips/trips.schemas.js";
import { startFakeGateways, testGatewayKeys } from "../../testing/fake-gateways.js";
import { DEMO_IMAGES_DIR, type DemoBooking, type DemoData, type DemoListing } from "./demo-data.js";

/**
 * The idempotent demo seed (dev only; see guard.ts, which callers must run first). Every row has a
 * stable key (account email, location slug, provider owner, listing slug, trip reference), so
 * running it again adds only what is missing (and the next days of availability).
 *
 * It writes through the app's own services wherever one exists (listings, amenities, photos,
 * approval, bookings, payments, settlement, reviews, payouts, verification), so every price,
 * policy and total is computed and checked exactly as in the app. The services' clock is set to a
 * date before each past booking. The "Khalti" payment runs the real Khalti flow against a local
 * fake gateway: no network, no real money.
 */

export interface DemoSeedSummary {
  accounts: number;
  providers: number;
  pendingProviders: number;
  listingsByType: Record<string, number>;
  photos: number;
  trips: number;
  bookingItems: number;
  reviews: number;
  invoices: number;
  payouts: Record<string, number>;
  auditEntries: number;
}

const DAYS_ON_SALE = 30;
const CONCURRENCY = 3;

async function inBatches<T>(items: readonly T[], run: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      for (let next = queue.shift(); next !== undefined; next = queue.shift()) await run(next);
    }),
  );
}

const noon = (date: string): Date => new Date(`${date}T06:15:00.000Z`); // 12:00 in Nepal

export async function seedDemoData(options: {
  prisma: PrismaClient;
  storage: DocumentStorage;
  data: DemoData;
  log?: (message: string) => void;
}): Promise<DemoSeedSummary> {
  const { prisma, storage, data } = options;
  const log = options.log ?? (() => undefined);
  const today = todayInKathmandu();
  const now = () => new Date();

  const ctx = (userId: string, role: AuditContext["actorRole"]): AuditContext => ({
    actorUserId: userId,
    actorRole: role,
    ip: null,
    requestId: "demo-seed",
  });

  // ---------------------------------------------------------------- accounts
  newPasswordSchema.parse(data.password);
  const passwordHash = await hashPassword(data.password);
  const userId = new Map<string, string>();
  for (const account of data.accounts) {
    const credentials = account.login ? { passwordHash } : {};
    const user = await prisma.user.upsert({
      where: { email: account.email },
      create: {
        email: account.email,
        fullName: account.fullName,
        role: account.role,
        ...credentials,
      },
      update: { status: "ACTIVE", ...credentials },
      select: { id: true },
    });
    userId.set(account.email, user.id);
  }
  const idOf = (email: string): string => {
    const id = userId.get(email);
    if (!id) throw new Error(`demo data names an unknown account: ${email}`);
    return id;
  };
  const adminAccount = data.accounts.find((a) => a.role === "ADMIN")!;
  const adminCtx = ctx(idOf(adminAccount.email), "ADMIN");
  log(`accounts: ${data.accounts.length}`);

  // ---------------------------------------------------------------- locations (shared, kept)
  const locationId = new Map<string, string>();
  for (const loc of data.locations) {
    const parentId = loc.parent ? locationId.get(loc.parent) : null;
    const row = await prisma.location.upsert({
      where: { slug: loc.slug },
      create: { slug: loc.slug, name: loc.name, kind: loc.kind, parentId: parentId ?? null },
      update: {},
      select: { id: true },
    });
    locationId.set(loc.slug, row.id);
  }
  const placeOf = (slug: string): string => {
    const id = locationId.get(slug);
    if (!id) throw new Error(`demo data names an unknown location: ${slug}`);
    return id;
  };
  log(`locations: ${data.locations.length}`);

  // ---------------------------------------------------------------- providers and policies
  const policies = createCancellationPoliciesService({ prisma });
  const providerByKey = new Map<string, { id: string; ownerId: string }>();
  const policyId = new Map<string, string>(); // `${provider key}|${policy name}`
  for (const spec of data.providers) {
    const ownerId = idOf(spec.ownerEmail);
    const found = await prisma.provider.findFirst({
      where: { ownerUserId: ownerId, legalName: spec.name },
      select: { id: true },
    });
    const id =
      found?.id ??
      (
        await prisma.provider.create({
          data: {
            ownerUserId: ownerId,
            providerTypeCode: spec.providerTypeCode,
            legalName: spec.name,
            displayName: spec.name,
            description: spec.description,
            status: "VERIFIED",
            verifiedAt: new Date(),
          },
          select: { id: true },
        })
      ).id;
    providerByKey.set(spec.key, { id, ownerId });
    if ((await prisma.providerPayoutAccount.count({ where: { providerId: id } })) === 0) {
      await prisma.providerPayoutAccount.create({
        data: { providerId: id, ...spec.bank, isDefault: true, verifiedAt: new Date() },
      });
    }
    for (const name of spec.policies) {
      const existing = await prisma.cancellationPolicy.findFirst({
        where: { providerId: id, name },
        select: { id: true },
      });
      let pid = existing?.id;
      if (!pid) {
        const created = await policies.create(
          ctx(ownerId, "PARTNER"),
          id,
          "VERIFIED",
          createPolicyBodySchema.parse(data.policies[name]),
          null,
        );
        pid = created.resourceId;
      }
      policyId.set(`${spec.key}|${name}`, pid);
    }
  }
  log(`providers: ${data.providers.length}`);

  // ---------------------------------------------------------------- listings
  const listings = createListingManagementService({ prisma });
  const amenities = createAmenitiesService({ prisma });
  const photos = createListingPhotosService({ prisma, storage, now });
  const moderation = createModerationService({ prisma, now });
  const listingBySlug = new Map<string, { id: string; spec: DemoListing }>();

  async function ensureListing(spec: DemoListing): Promise<void> {
    const provider = providerByKey.get(spec.provider)!;
    const partner = { providerId: provider.id, providerStatus: "VERIFIED" as const };
    const partnerCtx = ctx(provider.ownerId, "PARTNER");
    let row = await prisma.listing.findFirst({
      where: {
        providerId: provider.id,
        OR: [{ slug: spec.slug }, { title: spec.title }],
      },
      select: { id: true, slug: true, status: true },
    });
    if (!row) {
      const details = Object.fromEntries(
        Object.entries(spec.details).map(([key, value]) => [
          key,
          key.endsWith("LocationId") ? placeOf(String(value)) : value,
        ]),
      );
      const created = await listings.create(
        partner,
        provider.ownerId,
        createListingBodySchema.parse({
          listingTypeCode: spec.listingTypeCode,
          title: spec.title,
          description: spec.description,
          parentId: spec.parent ? listingBySlug.get(spec.parent)!.id : null,
          locationId: placeOf(spec.location),
          basePriceMinor: spec.priceMinor,
          serviceChargeRateBps: spec.serviceChargeRateBps,
          taxRateBps: spec.taxRateBps,
          defaultCancellationPolicyId: policyId.get(`${spec.provider}|${spec.policy}`) ?? null,
          addressLine: spec.addressLine ?? null,
          attributes: spec.attributes ?? {},
          details,
        }),
        null,
      );
      row = await prisma.listing.update({
        where: { id: created.resourceId },
        data: { slug: spec.slug },
        select: { id: true, slug: true, status: true },
      });
    }
    listingBySlug.set(spec.slug, { id: row.id, spec });

    if ((await prisma.listingAmenity.count({ where: { listingId: row.id } })) === 0) {
      await amenities.setForListing(partnerCtx, provider.id, row.id, spec.amenities);
    }
    // Count removed photos too: a photo someone deleted while testing is not uploaded again.
    if ((await prisma.listingPhoto.count({ where: { listingId: row.id } })) === 0) {
      for (const file of spec.photos) {
        const bytes = await readFile(new URL(file, DEMO_IMAGES_DIR));
        await photos.upload(partnerCtx, provider.id, row.id, bytes, "image/jpeg");
      }
    }
    if (row.status === "DRAFT") {
      await prisma.listing.update({ where: { id: row.id }, data: { status: "PENDING_REVIEW" } });
      await moderation.approveListing(adminCtx, row.id);
    }
    if (spec.capacity > 0) {
      await prisma.inventorySlot.createMany({
        data: Array.from({ length: DAYS_ON_SALE }, (_, i) => ({
          listingId: row.id,
          serviceDate: toDbDate(addDays(today, i)),
          capacityTotal: spec.capacity,
        })),
        skipDuplicates: true,
      });
    }
  }

  // Containers (rooms point at them) first.
  await inBatches(
    data.listings.filter((l) => !l.parent),
    ensureListing,
  );
  await inBatches(
    data.listings.filter((l) => l.parent),
    ensureListing,
  );
  log(`listings: ${listingBySlug.size}`);

  // ---------------------------------------------------------------- bookings
  const fake = await startFakeGateways(testGatewayKeys());
  const gateways = createGateways({ khalti: fake.khaltiConfig, simulated: true });
  const reviews = createReviewsService({ prisma, storage, now });
  const bookingsService = createProviderBookingsService({ prisma, now });

  async function ensureBooking(booking: DemoBooking): Promise<void> {
    const customerId = idOf(booking.customer);
    // The clock of this booking: ten days before its earliest service (never after today).
    const earliest = Math.max(...booking.items.map((i) => i.daysAgo), 0);
    const clock = noon(addDays(today, -(earliest + 10)));
    const then = () => clock;
    const trips = createTripsService({ prisma, now: then, holdMinutes: 60 * 24 * 3650 });
    const payments = createPaymentsService({
      prisma,
      now: then,
      config: { gateways, publicWebUrl: "http://localhost:3000", mode: "uat" },
    });

    let trip = await prisma.trip.findUnique({ where: { reference: booking.reference } });
    if (trip && trip.customerId !== customerId) {
      throw new Error(`trip ${booking.reference} belongs to another account`);
    }
    if (!trip) {
      const created = await trips.createTrip(customerId, { currency: "NPR" });
      trip = await prisma.trip.update({
        where: { id: created.id },
        data: { reference: booking.reference },
      });
    }
    const tripId = trip.id;

    if (trip.status === "DRAFT") {
      for (const wanted of booking.items) {
        const listing = listingBySlug.get(wanted.listing)!;
        const present = await prisma.bookingItem.count({
          where: { tripId, listingId: listing.id },
        });
        if (present > 0) continue;
        const startDate = addDays(today, -wanted.daysAgo);
        const ranged = ["night", "day"].includes(
          (
            await prisma.listingType.findUniqueOrThrow({
              where: { code: listing.spec.listingTypeCode },
            })
          ).unitLabel,
        );
        const dates = Array.from({ length: ranged ? wanted.nights : 1 }, (_, i) =>
          addDays(startDate, i),
        );
        await prisma.inventorySlot.createMany({
          data: dates.map((date) => ({
            listingId: listing.id,
            serviceDate: toDbDate(date),
            capacityTotal: listing.spec.capacity,
          })),
          skipDuplicates: true,
        });
        await trips.addItem(
          tripId,
          customerId,
          addItemBodySchema.parse({
            listingId: listing.id,
            startDate,
            ...(ranged ? { endDate: addDays(startDate, wanted.nights) } : {}),
            quantity: wanted.quantity,
            paymentMethod: wanted.paymentMethod,
          }),
        );
      }
      await trips.confirm(tripId, customerId);
    }

    // Online money still due: pay it (the real Khalti flow against the local fake, or simulated).
    const unpaid = await prisma.bookingItem.count({
      where: { tripId, status: "PENDING", paymentStatus: "UNPAID" },
    });
    if (unpaid > 0) {
      const gateway = booking.gateway ?? "simulated";
      const intent = await payments.createIntent(tripId, customerId, gateway);
      if (gateway === "khalti") {
        const { gatewayReference } = await prisma.payment.findUniqueOrThrow({
          where: { id: intent.payment.id },
        });
        fake.khalti.complete(gatewayReference!);
        await payments.handleCallback("khalti", intent.payment.id, { pidx: gatewayReference! });
      } else {
        await payments.confirmPayment(
          tripId,
          customerId,
          intent.payment.id,
          confirmPaymentBodySchema.parse({}),
        );
      }
    }

    // Finished services: completed, paid at the property where recorded, reviewed where given.
    const items = await prisma.bookingItem.findMany({
      where: { tripId },
      include: { review: { select: { id: true } }, listing: { select: { slug: true } } },
    });
    for (const item of items) {
      const wanted = booking.items.find((i) => i.listing === item.listing.slug);
      if (!wanted) continue;
      const last = lastServiceDate(
        fromDbDate(item.startDate),
        item.endDate ? fromDbDate(item.endDate) : null,
      );
      if (last >= today || !["CONFIRMED", "COMPLETED"].includes(item.status)) continue;
      if (item.status === "CONFIRMED") {
        await prisma.bookingItem.update({
          where: { id: item.id },
          data: { status: "COMPLETED", completedAt: noon(addDays(last, 1)) },
        });
      }
      if (item.paymentStatus === "PAY_AT_PROPERTY" && wanted.settle) {
        const owner = await prisma.provider.findUniqueOrThrow({
          where: { id: item.providerId },
          select: { ownerUserId: true },
        });
        await bookingsService.settleAtProperty(
          ctx(owner.ownerUserId, "PARTNER"),
          { providerId: item.providerId, providerStatus: "VERIFIED" },
          item.id,
          `demo-settle-${item.id}`,
        );
      }
      if (wanted.review && !item.review) {
        await reviews.create(
          ctx(customerId, "CUSTOMER"),
          tripId,
          customerId,
          item.id,
          wanted.review,
        );
      }
    }
    const open = await prisma.bookingItem.count({
      where: { tripId, status: { notIn: ["COMPLETED", "CANCELLED"] } },
    });
    if (open === 0) {
      await prisma.trip.updateMany({
        where: { id: tripId, status: "CONFIRMED" },
        data: { status: "COMPLETED" },
      });
    }
    log(`booking ${booking.reference} ready`);
  }

  try {
    for (const booking of data.bookings) await ensureBooking(booking);
  } finally {
    await fake.close();
  }

  // ---------------------------------------------------------------- payouts (demo items only)
  const payouts = createPayoutsService({ prisma, now });
  const demoCustomerIds = [...userId.values()];
  for (const provider of providerByKey.values()) {
    const eligible = await prisma.bookingItem.findMany({
      where: {
        providerId: provider.id,
        trip: { customerId: { in: demoCustomerIds } },
        status: "COMPLETED",
        paymentStatus: "PAID",
        payoutStatus: "PENDING",
        payoutId: null,
      },
      select: { id: true, startDate: true, currency: true },
    });
    const months = [...new Set(eligible.map((i) => fromDbDate(i.startDate).slice(0, 7)))].sort();
    const created: string[] = [];
    for (const month of months) {
      const period = payoutPeriod(month);
      const exists = await prisma.payout.count({
        where: { providerId: provider.id, periodStart: toDbDate(period.start) },
      });
      if (exists > 0) continue;
      const ids = eligible
        .filter((i) => fromDbDate(i.startDate).startsWith(month))
        .map((i) => i.id);
      const batch = await prisma.$transaction(
        async (tx) => {
          const row = await tx.payout.create({
            data: {
              providerId: provider.id,
              currency: "NPR",
              periodStart: toDbDate(period.start),
              periodEnd: toDbDate(period.end),
              amountMinor: 0n,
              createdById: adminCtx.actorUserId,
            },
          });
          await tx.bookingItem.updateMany({
            where: { id: { in: ids } },
            data: { payoutId: row.id },
          });
          await refreshPayoutSums(tx, row.id);
          return row;
        },
        { maxWait: 15_000, timeout: 60_000 },
      );
      created.push(batch.id);
    }
    // The newest month stays ready to schedule (for the admin to try); older ones are paid.
    for (const [i, id] of created.slice(0, -1).entries()) {
      await payouts.schedule(adminCtx, id);
      await payouts.markPaid(adminCtx, id, `DEMO-BANK-TRF-${String(i + 1).padStart(4, "0")}`);
    }
  }
  log("payouts ready");

  // ---------------------------------------------------------------- a provider to verify
  const providers = createProvidersService({ prisma, now, storage });
  const pending = data.pendingProvider;
  const applicantId = idOf(pending.ownerEmail);
  let applicant = await prisma.provider.findFirst({ where: { ownerUserId: applicantId } });
  if (!applicant) {
    const { ownerEmail: _owner, ...fields } = pending;
    const created = await providers.onboard(
      ctx(applicantId, "CUSTOMER"),
      onboardingBodySchema.parse(fields),
      null,
    );
    applicant = await prisma.provider.findUniqueOrThrow({ where: { id: created.resourceId } });
  }
  if (applicant.status === "DRAFT") {
    const applicantCtx = ctx(applicantId, "PARTNER");
    const required = await prisma.providerTypeRequiredDocument.findMany({
      where: { providerTypeCode: applicant.providerTypeCode },
      orderBy: [{ requirement: "asc" }, { documentType: "asc" }],
    });
    const byRequirement = new Map(required.map((r) => [r.requirement, r.documentType]));
    const pdf = Buffer.from(
      "%PDF-1.4\n1 0 obj << /Title (MeroStay demo document) >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n",
      "latin1",
    );
    for (const documentType of byRequirement.values()) {
      const done = await prisma.providerDocument.count({
        where: { providerId: applicant.id, documentType, uploadedAt: { not: null } },
      });
      if (done > 0) continue;
      const requested = await providers.requestDocumentUpload(
        applicantCtx,
        applicant.id,
        applicant.status,
        documentBodySchema.parse({
          documentType,
          fileName: `demo-${documentType.toLowerCase()}.pdf`,
          mimeType: "application/pdf",
          sizeBytes: pdf.length,
        }),
        null,
      );
      await providers.uploadDocumentFile(
        applicantCtx,
        applicant.id,
        applicant.status,
        requested.resourceId,
        pdf,
        "application/pdf",
      );
      await providers.confirmDocument(
        applicantCtx,
        applicant.id,
        applicant.status,
        requested.resourceId,
      );
    }
    await providers.submitForVerification(applicantCtx, applicant.id);
  }
  log("pending verification ready");

  // ---------------------------------------------------------------- summary
  const ownerIds = [...userId.values()];
  const demoProviders = await prisma.provider.findMany({
    where: { ownerUserId: { in: ownerIds } },
    select: { id: true, status: true },
  });
  const providerIds = demoProviders.map((p) => p.id);
  const byType = await prisma.listing.groupBy({
    by: ["listingTypeCode"],
    where: { providerId: { in: providerIds }, status: "APPROVED" },
    _count: { _all: true },
  });
  const payoutRows = await prisma.payout.groupBy({
    by: ["status"],
    where: { providerId: { in: providerIds } },
    _count: { _all: true },
  });
  const inDemoTrips = { trip: { customerId: { in: ownerIds } } };
  return {
    accounts: ownerIds.length,
    providers: demoProviders.filter((p) => p.status === "VERIFIED").length,
    pendingProviders: demoProviders.filter((p) => p.status === "PENDING_VERIFICATION").length,
    listingsByType: Object.fromEntries(byType.map((r) => [r.listingTypeCode, r._count._all])),
    photos: await prisma.listingPhoto.count({
      where: { status: "ACTIVE", listing: { providerId: { in: providerIds } } },
    }),
    trips: await prisma.trip.count({ where: { customerId: { in: ownerIds } } }),
    bookingItems: await prisma.bookingItem.count({ where: inDemoTrips }),
    reviews: await prisma.review.count({ where: { providerId: { in: providerIds } } }),
    invoices: await prisma.providerInvoice.count({ where: { providerId: { in: providerIds } } }),
    payouts: Object.fromEntries(payoutRows.map((r) => [r.status, r._count._all])),
    auditEntries: await prisma.auditLog.count({ where: { actorUserId: { in: ownerIds } } }),
  };
}
