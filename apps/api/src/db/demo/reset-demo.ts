import { Prisma, type PrismaClient } from "../../generated/prisma/client.js";
import type { DocumentStorage } from "../../lib/storage/index.js";
import type { DemoData } from "./demo-data.js";

/**
 * Wipes the demo data (dev only; see guard.ts, which callers must run first).
 *
 * "Demo rows" are those of the accounts listed in demo-data.json: their trips (with payments,
 * refunds, invoices and reviews), their businesses (listings, photos, documents, policies, payouts)
 * and their audit entries. Locations are shared geography and stay.
 *
 * The database deliberately refuses to delete money, review, photo and audit history. For this
 * wipe only (owner decision 2026-11-29), the USER triggers of the tables below are switched off
 * INSIDE ONE TRANSACTION and switched on again before it commits: any error rolls everything back,
 * triggers included. Foreign keys and CHECK constraints stay on throughout. Never used by the app.
 *
 * It refuses, changing nothing, when other people's data depends on a demo row (an account of your
 * own booked a demo listing, or a demo booking sits in a non-demo provider's payout). A demo
 * account that non-demo rows still point at (it approved a real listing, say) is kept and reported.
 */

export class DemoResetBlocked extends Error {}

export interface DemoResetSummary {
  trips: number;
  listings: number;
  providers: number;
  accounts: number;
  keptAccounts: string[];
  storedFiles: number;
}

const GUARDED_TABLES = [
  "audit_log",
  "booking_item_slots",
  "booking_items",
  "cancellation_policies",
  "inventory_slots",
  "listing_amenities",
  "listing_photos",
  "listings",
  "payment_allocations",
  "payment_reconciliations",
  "payments",
  "payouts",
  "provider_clawback_recoveries",
  "provider_clawbacks",
  "provider_documents",
  "provider_invoice_adjustments",
  "provider_invoices",
  "providers",
  "refund_requests",
  "review_photos",
  "reviews",
  "settlement_reconciliation_resolutions",
  "trips",
  "users",
] as const;

export async function resetDemoData(options: {
  prisma: PrismaClient;
  storage: DocumentStorage;
  data: DemoData;
}): Promise<DemoResetSummary> {
  const { prisma, storage, data } = options;
  const emails = data.accounts.map((a) => a.email);
  const users = await prisma.user.findMany({
    where: { email: { in: emails } },
    select: { id: true, email: true },
  });
  const userIds = users.map((u) => u.id);
  const empty = {
    trips: 0,
    listings: 0,
    providers: 0,
    accounts: 0,
    keptAccounts: [],
    storedFiles: 0,
  };
  if (userIds.length === 0) return empty;

  const result = await prisma.$transaction(
    async (tx) => {
      const providerIds = (
        await tx.provider.findMany({
          where: { ownerUserId: { in: userIds } },
          select: { id: true },
        })
      ).map((p) => p.id);
      const listingIds = (
        await tx.listing.findMany({
          where: { providerId: { in: providerIds } },
          select: { id: true },
        })
      ).map((l) => l.id);
      const tripIds = (
        await tx.trip.findMany({ where: { customerId: { in: userIds } }, select: { id: true } })
      ).map((t) => t.id);

      // Refuse before changing anything if other people's data depends on the demo rows.
      const foreign = await tx.bookingItem.findMany({
        where: {
          tripId: { notIn: tripIds },
          OR: [{ listingId: { in: listingIds } }, { providerId: { in: providerIds } }],
        },
        select: { trip: { select: { reference: true } } },
      });
      if (foreign.length > 0) {
        const refs = [...new Set(foreign.map((f) => f.trip.reference))].join(", ");
        throw new DemoResetBlocked(
          `Nothing was changed: trips of non-demo accounts book demo listings (${refs}). ` +
            "Book demo listings with demo accounts only, or remove those trips yourself.",
        );
      }
      const paidOut = await tx.bookingItem.findMany({
        where: {
          tripId: { in: tripIds },
          providerId: { notIn: providerIds },
          payoutId: { not: null },
        },
        select: { trip: { select: { reference: true } } },
      });
      if (paidOut.length > 0) {
        const refs = [...new Set(paidOut.map((f) => f.trip.reference))].join(", ");
        throw new DemoResetBlocked(
          `Nothing was changed: demo bookings are part of a non-demo provider's payout (${refs}).`,
        );
      }

      const items = await tx.bookingItem.findMany({
        where: { tripId: { in: tripIds } },
        select: {
          id: true,
          status: true,
          listingId: true,
          slots: { select: { inventorySlotId: true, units: true } },
        },
      });
      const itemIds = items.map((i) => i.id);
      const payments = await tx.payment.findMany({
        where: { tripId: { in: tripIds } },
        select: { id: true },
      });
      const paymentIds = payments.map((p) => p.id);
      const payoutIds = (
        await tx.payout.findMany({
          where: { providerId: { in: providerIds } },
          select: { id: true },
        })
      ).map((p) => p.id);

      const reviewWhere = {
        OR: [{ listingId: { in: listingIds } }, { authorId: { in: userIds } }],
      };
      const keys = [
        ...(
          await tx.listingPhoto.findMany({
            where: { listingId: { in: listingIds } },
            select: { storageKey: true },
          })
        ).map((r) => r.storageKey),
        ...(
          await tx.reviewPhoto.findMany({
            where: { review: reviewWhere },
            select: { storageKey: true },
          })
        ).map((r) => r.storageKey),
        ...(
          await tx.providerDocument.findMany({
            where: { providerId: { in: providerIds } },
            select: { storageKey: true },
          })
        ).flatMap((r) => (r.storageKey ? [r.storageKey] : [])),
      ];

      for (const table of GUARDED_TABLES) {
        await tx.$executeRaw(Prisma.raw(`ALTER TABLE "${table}" DISABLE TRIGGER USER`));
      }

      // Give back seats and rooms that demo bookings hold on listings that stay.
      const demoListings = new Set(listingIds);
      for (const item of items) {
        if (demoListings.has(item.listingId)) continue;
        if (["CANCELLED", "EXPIRED"].includes(item.status)) continue;
        for (const slot of item.slots) {
          if (!slot.inventorySlotId) continue;
          await tx.inventorySlot.update({
            where: { id: slot.inventorySlotId },
            data: { capacityBooked: { decrement: slot.units } },
          });
        }
      }

      // Children before parents.
      await tx.settlementReconciliationResolution.deleteMany({
        where: { bookingItemId: { in: itemIds } },
      });
      await tx.providerClawbackRecovery.deleteMany({
        where: {
          OR: [{ payoutId: { in: payoutIds } }, { clawback: { providerId: { in: providerIds } } }],
        },
      });
      await tx.providerClawback.deleteMany({
        where: {
          OR: [{ bookingItemId: { in: itemIds } }, { providerId: { in: providerIds } }],
        },
      });
      await tx.providerInvoiceAdjustment.deleteMany({ where: { bookingItemId: { in: itemIds } } });
      await tx.reviewPhoto.deleteMany({ where: { review: reviewWhere } });
      await tx.review.deleteMany({ where: reviewWhere });
      await tx.refundRequest.deleteMany({ where: { paymentId: { in: paymentIds } } });
      await tx.paymentGatewayCheck.deleteMany({ where: { paymentId: { in: paymentIds } } });
      await tx.paymentReconciliation.deleteMany({ where: { tripId: { in: tripIds } } });
      await tx.paymentAllocation.deleteMany({
        where: {
          OR: [{ paymentId: { in: paymentIds } }, { bookingItemId: { in: itemIds } }],
        },
      });
      await tx.bookingItemSlot.deleteMany({ where: { bookingItemId: { in: itemIds } } });
      await tx.bookingItem.deleteMany({ where: { id: { in: itemIds } } });
      await tx.payment.deleteMany({ where: { id: { in: paymentIds } } });
      await tx.providerInvoice.deleteMany({
        where: { OR: [{ tripId: { in: tripIds } }, { providerId: { in: providerIds } }] },
      });
      await tx.payout.deleteMany({ where: { id: { in: payoutIds } } });
      // Outbox rows about demo trips or to demo accounts (Phase 16).
      await tx.notification.deleteMany({
        where: { OR: [{ tripId: { in: tripIds } }, { userId: { in: userIds } }] },
      });
      await tx.trip.deleteMany({ where: { id: { in: tripIds } } });
      await tx.listingPhoto.deleteMany({ where: { listingId: { in: listingIds } } });
      await tx.inventorySlot.deleteMany({ where: { listingId: { in: listingIds } } });
      // Rooms before the properties that group them; detail rows and amenities cascade.
      await tx.listing.deleteMany({ where: { id: { in: listingIds }, parentId: { not: null } } });
      await tx.listing.deleteMany({ where: { id: { in: listingIds } } });
      await tx.providerDocument.deleteMany({ where: { providerId: { in: providerIds } } });
      await tx.providerPayoutAccount.deleteMany({ where: { providerId: { in: providerIds } } });
      await tx.provider.updateMany({
        where: { id: { in: providerIds } },
        data: { defaultCancellationPolicyId: null },
      });
      await tx.cancellationPolicy.deleteMany({ where: { providerId: { in: providerIds } } });
      await tx.provider.deleteMany({ where: { id: { in: providerIds } } });

      // Accounts: their own traces first, then the accounts nothing else points at.
      await tx.auditLog.deleteMany({ where: { actorUserId: { in: userIds } } });
      await tx.idempotencyKey.deleteMany({ where: { userId: { in: userIds } } });
      await tx.notification.deleteMany({ where: { userId: { in: userIds } } });
      await tx.session.deleteMany({ where: { userId: { in: userIds } } });
      await tx.adminSetupToken.deleteMany({ where: { userId: { in: userIds } } });

      const references = await tx.$queryRaw<{ table_name: string; column_name: string }[]>`
        SELECT c.conrelid::regclass::text AS table_name, a.attname::text AS column_name
        FROM pg_constraint c
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
        WHERE c.contype = 'f' AND c.confrelid = 'users'::regclass`;
      const removable: string[] = [];
      const kept: string[] = [];
      for (const user of users) {
        let used = false;
        for (const ref of references) {
          // Table and column names come from the database catalogue, not from input.
          const rows = await tx.$queryRaw<{ n: number }[]>(
            Prisma.sql`SELECT count(*)::int AS n FROM ${Prisma.raw(ref.table_name)}
              WHERE ${Prisma.raw(`"${ref.column_name}"`)} = ${user.id}::uuid`,
          );
          if ((rows[0]?.n ?? 0) > 0) {
            used = true;
            break;
          }
        }
        if (used) kept.push(user.email!);
        else removable.push(user.id);
      }
      await tx.user.deleteMany({ where: { id: { in: removable } } });

      for (const table of GUARDED_TABLES) {
        await tx.$executeRaw(Prisma.raw(`ALTER TABLE "${table}" ENABLE TRIGGER USER`));
      }

      return {
        keys,
        trips: tripIds.length,
        listings: listingIds.length,
        providers: providerIds.length,
        accounts: removable.length,
        keptAccounts: kept,
      };
    },
    { maxWait: 30_000, timeout: 600_000 },
  );

  // Files only after the rows are gone for good.
  const { keys, ...summary } = result;
  let storedFiles = 0;
  for (const key of keys) {
    await storage.delete(key).then(
      () => storedFiles++,
      () => undefined,
    );
  }
  return { ...summary, storedFiles };
}
