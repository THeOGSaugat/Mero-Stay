import { randomBytes } from "node:crypto";
import { addDays, toDbDate, todayInKathmandu } from "../domain/dates.js";
import { calculateItemCharges, resolveCommissionRateBps, summarizeTrip } from "../domain/money.js";
import { serviceStartFields } from "../domain/refunds.js";
import type { PrismaClient } from "../generated/prisma/client.js";

/**
 * A confirmed, pay-at-property booking whose service is already OVER (tests and the E2E world
 * only). The API refuses bookings in the past and the database checks review eligibility against
 * the real clock, so reviewable bookings are written directly, with money that passes every CHECK.
 */
export async function createPastBooking(
  prisma: PrismaClient,
  input: {
    customerId: string;
    listing: {
      id: string;
      providerId: string;
      listingTypeCode: string;
      basePriceMinor: bigint;
      serviceChargeRateBps?: number;
      taxRateBps?: number;
    };
    /** Nights or days, ending yesterday (Nepal) by default. */
    days?: number;
    endsDaysAgo?: number;
    status?: "CONFIRMED" | "CANCELLED";
  },
): Promise<{ tripId: string; itemId: string; startDate: string }> {
  const days = input.days ?? 1;
  const today = todayInKathmandu();
  const endExclusive = addDays(today, -(input.endsDaysAgo ?? 0));
  const startDate = addDays(endExclusive, -days);
  const charges = calculateItemCharges({
    lines: Array.from({ length: days }, () => ({
      units: 1,
      unitPriceMinor: input.listing.basePriceMinor,
    })),
    serviceChargeRateBps: input.listing.serviceChargeRateBps ?? 0,
    taxRateBps: input.listing.taxRateBps ?? 0,
    commissionRateBps: resolveCommissionRateBps({}),
  });
  const totals = summarizeTrip("NPR", [{ ...charges, currency: "NPR" }]);
  const cancelled = input.status === "CANCELLED";
  const trip = await prisma.trip.create({
    data: {
      reference: `MS-PB${randomBytes(4).toString("hex").toUpperCase()}`,
      customerId: input.customerId,
      status: cancelled ? "CANCELLED" : "CONFIRMED",
      currency: "NPR",
      subtotalMinor: cancelled ? 0n : totals.subtotalMinor,
      serviceChargeMinor: cancelled ? 0n : totals.serviceChargeMinor,
      taxMinor: cancelled ? 0n : totals.taxMinor,
      totalMinor: cancelled ? 0n : totals.totalMinor,
      commissionTotalMinor: cancelled ? 0n : totals.commissionTotalMinor,
      confirmedAt: new Date(),
      ...(cancelled ? { cancelledAt: new Date() } : {}),
    },
  });
  const item = await prisma.bookingItem.create({
    data: {
      tripId: trip.id,
      listingId: input.listing.id,
      providerId: input.listing.providerId,
      listingTypeCode: input.listing.listingTypeCode,
      status: input.status ?? "CONFIRMED",
      startDate: toDbDate(startDate),
      endDate: days > 1 ? toDbDate(endExclusive) : null,
      ...serviceStartFields(startDate, null),
      quantity: charges.quantity,
      subtotalMinor: charges.subtotalMinor,
      serviceChargeRateBps: charges.serviceChargeRateBps,
      serviceChargeMinor: charges.serviceChargeMinor,
      taxRateBps: charges.taxRateBps,
      taxMinor: charges.taxMinor,
      totalMinor: charges.totalMinor,
      commissionRateBps: charges.commissionRateBps,
      commissionMinor: charges.commissionMinor,
      providerPayoutMinor: charges.providerPayoutMinor,
      paymentStatus: "PAY_AT_PROPERTY",
      payoutStatus: "NOT_APPLICABLE",
      ...(cancelled ? { commissionStatus: "WAIVED" as const, cancelledAt: new Date() } : {}),
      confirmedAt: new Date(),
      slots: {
        create: charges.lines.map((line, i) => ({
          serviceDate: toDbDate(addDays(startDate, i)),
          units: line.units,
          unitPriceMinor: line.unitPriceMinor,
          amountMinor: line.amountMinor,
        })),
      },
    },
  });
  return { tripId: trip.id, itemId: item.id, startDate };
}
