import { createHash } from "node:crypto";
import type { Prisma } from "../../generated/prisma/client.js";
import { fromDbDate } from "../../domain/dates.js";
import { currencyExponent } from "../../lib/money-json.js";
import { paymentMethodOf } from "../trips/trip-pricing.js";
import type { TemplateName, TemplatePayload } from "./templates.js";

/**
 * The notification OUTBOX writer (Phase 16, ADR 0022). Each function is called INSIDE the
 * transaction of the business change it reports, with that transaction's client, so a
 * notification exists exactly when its change committed: a rollback removes both, a crash after
 * the commit loses neither. Nothing is sent here; the worker (src/jobs/notifications.ts) sends.
 *
 * Every row has a dedupe key (event + recipient): writing the same event twice adds nothing.
 * A recipient without an email address is skipped; SMS are queued only for Nepali mobile numbers
 * (Sparrow delivers nowhere else; gap 46).
 */

type Tx = Prisma.TransactionClient;

interface Draft<T extends TemplateName = TemplateName> {
  template: T;
  channel: "EMAIL" | "SMS";
  recipient: string;
  userId: string | null;
  tripId: string | null;
  payload: TemplatePayload<T>;
  dedupeKey: string;
  sensitive?: boolean;
}

const EMAIL = /^[^@\s]+@[^@\s]+$/;
/** SMS go through Sparrow, which delivers to Nepali mobile numbers only (+977 96/97/98…). */
const NEPALI_MOBILE = /^\+9779[678]\d{8}$/;

/** Writes the drafts; rows whose dedupe key exists are skipped. Returns how many were added. */
export async function enqueue(tx: Tx, drafts: Draft[]): Promise<number> {
  const rows = drafts.filter((d) =>
    d.channel === "EMAIL"
      ? EMAIL.test(d.recipient) && d.recipient.length <= 320
      : NEPALI_MOBILE.test(d.recipient),
  );
  if (rows.length === 0) return 0;
  const { count } = await tx.notification.createMany({
    data: rows.map((d) => ({
      template: d.template,
      channel: d.channel,
      recipient: d.recipient,
      userId: d.userId,
      tripId: d.tripId,
      payload: d.payload,
      dedupeKey: d.dedupeKey,
      sensitive: d.sensitive ?? false,
    })),
    skipDuplicates: true,
  });
  return count;
}

const digest = (parts: string[]) =>
  createHash("sha256")
    .update([...parts].sort().join(","), "utf8")
    .digest("hex")
    .slice(0, 24);

/**
 * Items just became CONFIRMED (owner decision 2026-12-02: pay-at-property items when the trip is
 * confirmed, online items when their payment succeeds): the customer gets a booking confirmation
 * (email, and SMS when a phone number is known), each provider of those items a new-booking email.
 */
export async function queueItemsConfirmed(
  tx: Tx,
  tripId: string,
  itemIds: string[],
): Promise<number> {
  if (itemIds.length === 0) return 0;
  const trip = await tx.trip.findUniqueOrThrow({
    where: { id: tripId },
    select: {
      id: true,
      reference: true,
      currency: true,
      contactName: true,
      contactEmail: true,
      contactPhone: true,
      customer: { select: { id: true, fullName: true, email: true, phone: true } },
    },
  });
  const items = await tx.bookingItem.findMany({
    where: { id: { in: itemIds }, tripId, status: "CONFIRMED" },
    orderBy: [{ startDate: "asc" }, { createdAt: "asc" }],
    select: {
      id: true,
      startDate: true,
      endDate: true,
      quantity: true,
      totalMinor: true,
      paymentStatus: true,
      listing: {
        select: {
          title: true,
          parent: { select: { title: true } },
          listingType: { select: { unitLabel: true } },
        },
      },
      provider: {
        select: {
          id: true,
          displayName: true,
          contactEmail: true,
          owner: { select: { id: true, email: true } },
        },
      },
    },
  });
  if (items.length === 0) return 0;

  const money = { currency: trip.currency, currencyExponent: currencyExponent(trip.currency) };
  const view = (item: (typeof items)[number]) => ({
    // A room is named with its property, unless its own title already says it.
    title:
      item.listing.parent && !item.listing.title.includes(item.listing.parent.title)
        ? `${item.listing.title}, ${item.listing.parent.title}`
        : item.listing.title,
    startDate: fromDbDate(item.startDate),
    endDate: item.endDate ? fromDbDate(item.endDate) : null,
    quantity: item.quantity,
    unitLabel: item.listing.listingType.unitLabel,
    totalMinor: item.totalMinor.toString(),
    paymentMethod: paymentMethodOf(item.paymentStatus),
  });
  const sum = (list: typeof items) => list.reduce((acc, i) => acc + i.totalMinor, 0n).toString();
  const customerName = trip.contactName ?? trip.customer.fullName;
  const key = digest(items.map((i) => i.id));

  const confirmation: TemplatePayload<"booking_confirmation"> = {
    tripId: trip.id,
    reference: trip.reference,
    customerName,
    ...money,
    items: items.map(view),
    totalMinor: sum(items),
  };
  const drafts: Draft[] = [];
  const email = trip.contactEmail ?? trip.customer.email;
  if (email) {
    drafts.push({
      template: "booking_confirmation",
      channel: "EMAIL",
      recipient: email,
      userId: trip.customer.id,
      tripId: trip.id,
      payload: confirmation,
      dedupeKey: `booking_confirmation:email:${trip.id}:${key}`,
    });
  }
  const phone = trip.contactPhone ?? trip.customer.phone;
  if (phone) {
    drafts.push({
      template: "booking_confirmation",
      channel: "SMS",
      recipient: phone.replace(/\s+/g, ""),
      userId: trip.customer.id,
      tripId: trip.id,
      payload: confirmation,
      dedupeKey: `booking_confirmation:sms:${trip.id}:${key}`,
    });
  }

  const byProvider = new Map<string, typeof items>();
  for (const item of items) {
    byProvider.set(item.provider.id, [...(byProvider.get(item.provider.id) ?? []), item]);
  }
  for (const list of byProvider.values()) {
    const provider = list[0]!.provider;
    const to = provider.contactEmail ?? provider.owner.email;
    if (!to) continue;
    drafts.push({
      template: "partner_booking_alert",
      channel: "EMAIL",
      recipient: to,
      userId: provider.owner.id,
      tripId: trip.id,
      payload: {
        reference: trip.reference,
        providerName: provider.displayName,
        // Partners see the guest by name only (ADR 0008).
        guestName: customerName,
        ...money,
        items: list.map(view),
        totalMinor: sum(list),
      },
      dedupeKey: `partner_booking_alert:${provider.id}:${trip.id}:${digest(list.map((i) => i.id))}`,
    });
  }
  return enqueue(tx, drafts);
}

/** An online payment succeeded: the customer gets a receipt. */
export async function queuePaymentReceived(tx: Tx, paymentId: string): Promise<number> {
  const payment = await tx.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: {
      id: true,
      gateway: true,
      capturedMinor: true,
      currency: true,
      completedAt: true,
      trip: {
        select: {
          id: true,
          reference: true,
          contactName: true,
          contactEmail: true,
          customer: { select: { id: true, fullName: true, email: true } },
        },
      },
    },
  });
  const { trip } = payment;
  const to = trip.contactEmail ?? trip.customer.email;
  if (!to || payment.capturedMinor <= 0n) return 0;
  return enqueue(tx, [
    {
      template: "payment_receipt",
      channel: "EMAIL",
      recipient: to,
      userId: trip.customer.id,
      tripId: trip.id,
      payload: {
        tripId: trip.id,
        reference: trip.reference,
        customerName: trip.contactName ?? trip.customer.fullName,
        paymentId: payment.id,
        gateway: payment.gateway,
        amountMinor: payment.capturedMinor.toString(),
        currency: payment.currency,
        currencyExponent: currencyExponent(payment.currency),
        paidAt: (payment.completedAt ?? new Date()).toISOString(),
      },
      dedupeKey: `payment_receipt:${payment.id}`,
    },
  ]);
}

/** A refund was completed (money sent back): the customer is told. */
export async function queueRefundCompleted(tx: Tx, refundId: string): Promise<number> {
  const refund = await tx.refundRequest.findUniqueOrThrow({
    where: { id: refundId },
    select: {
      id: true,
      gateway: true,
      amountMinor: true,
      currency: true,
      completedAt: true,
      bookingItemId: true,
      payment: {
        select: {
          trip: {
            select: {
              id: true,
              reference: true,
              contactName: true,
              contactEmail: true,
              customer: { select: { id: true, fullName: true, email: true } },
            },
          },
        },
      },
    },
  });
  const { trip } = refund.payment;
  const to = trip.contactEmail ?? trip.customer.email;
  if (!to) return 0;
  const item = refund.bookingItemId
    ? await tx.bookingItem.findUnique({
        where: { id: refund.bookingItemId },
        select: { listing: { select: { title: true } } },
      })
    : null;
  return enqueue(tx, [
    {
      template: "refund_processed",
      channel: "EMAIL",
      recipient: to,
      userId: trip.customer.id,
      tripId: trip.id,
      payload: {
        tripId: trip.id,
        reference: trip.reference,
        customerName: trip.contactName ?? trip.customer.fullName,
        refundId: refund.id,
        gateway: refund.gateway,
        amountMinor: refund.amountMinor.toString(),
        currency: refund.currency,
        currencyExponent: currencyExponent(refund.currency),
        itemTitle: item?.listing.title ?? null,
        completedAt: (refund.completedAt ?? new Date()).toISOString(),
      },
      dedupeKey: `refund_processed:${refund.id}`,
    },
  ]);
}

/**
 * A new admin's one-time setup link (gap 37). SENSITIVE: the payload holds the link, so it is
 * erased from the row once the row is final (a CHECK refuses a final row that still has it).
 */
export async function queueAdminSetupLink(
  tx: Tx,
  input: {
    userId: string;
    email: string | null;
    fullName: string;
    tokenId: string;
    setupPath: string;
    expiresAt: Date;
  },
): Promise<number> {
  if (!input.email) return 0;
  return enqueue(tx, [
    {
      template: "admin_setup_link",
      channel: "EMAIL",
      recipient: input.email,
      userId: input.userId,
      tripId: null,
      payload: {
        fullName: input.fullName,
        setupPath: input.setupPath,
        expiresAt: input.expiresAt.toISOString(),
      },
      dedupeKey: `admin_setup_link:${input.tokenId}`,
      sensitive: true,
    },
  ]);
}
