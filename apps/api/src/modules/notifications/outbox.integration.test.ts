import { randomUUID } from "node:crypto";
import { pino } from "pino";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../../app.js";
import { inspectDatabaseError } from "../../lib/database-errors.js";
import { createPrismaClient } from "../../lib/prisma.js";
import { testAuthConfig } from "../../testing/auth-config.js";
import { createWorld, type World } from "../../testing/fixtures.js";
import { resolveTestDatabase } from "../../testing/test-database.js";
import { hashPassword } from "../auth/password.js";
import { simulatedPayments } from "../payments/payments.config.js";
import { queueItemsConfirmed } from "./outbox.js";

/**
 * Phase 16 (ADR 0022): writing the notification outbox. Rows are written in the business
 * transaction (trip confirmed, payment received, admin created) or not at all, once per event,
 * and the database refuses rows that break the outbox's rules.
 */

vi.setConfig({ testTimeout: 120_000 });

const prisma = createPrismaClient(resolveTestDatabase().pooledUrl);
const app = createApp({
  logger: pino({ level: "silent" }),
  checkDatabase: () => Promise.resolve(),
  prisma,
  auth: testAuthConfig(),
  payments: simulatedPayments(),
});
let world: World;

interface Client {
  agent: ReturnType<typeof request.agent>;
  csrfToken: string;
  userId: string;
  email: string;
}

async function signUp(label: string, phone?: string): Promise<Client> {
  const agent = request.agent(app);
  const email = `${label}-${randomUUID().slice(0, 8)}@test.local`;
  const res = await agent.post("/api/v1/auth/register").send({
    email,
    password: "a long test passphrase",
    fullName: `${label} Traveller`,
    ...(phone ? { phone } : {}),
  });
  expect(res.status).toBe(201);
  const body = res.body as { data: { user: { id: string }; csrfToken: string } };
  return { agent, csrfToken: body.data.csrfToken, userId: body.data.user.id, email };
}

const post = (as: Client, url: string, body: object = {}) =>
  as.agent.post(url).set("X-CSRF-Token", as.csrfToken).send(body);

/** A trip with one item, confirmed. Pay at property → confirmed now; online → waits for payment. */
async function confirmedTrip(as: Client, paymentMethod: "online" | "pay_at_property") {
  const trip = (await post(as, "/api/v1/trips", { currency: "NPR" })).body as {
    data: { id: string };
  };
  const added = await post(as, `/api/v1/trips/${trip.data.id}/items`, {
    listingId: world.listings.bus.id,
    startDate: world.day(1),
    quantity: 1,
    paymentMethod,
  });
  expect(added.status).toBe(201);
  expect((await post(as, `/api/v1/trips/${trip.data.id}/confirm`)).status).toBe(200);
  return trip.data.id;
}

const rowsOfTrip = (tripId: string) =>
  prisma.notification.findMany({
    where: { tripId },
    orderBy: [{ template: "asc" }, { channel: "asc" }],
  });

const phoneNumber = () => `+97798${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`;

beforeAll(async () => {
  world = await createWorld(prisma);
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("writing the outbox in the business transaction", () => {
  it("confirming a pay-at-property trip queues the customer email and the partner email", async () => {
    const me = await signUp("notify");
    const tripId = await confirmedTrip(me, "pay_at_property");
    const rows = await rowsOfTrip(tripId);
    expect(rows.map((r) => [r.template, r.channel, r.recipient, r.status, r.attempts])).toEqual([
      ["booking_confirmation", "EMAIL", me.email, "PENDING", 0],
      ["partner_booking_alert", "EMAIL", world.users.owner.email, "PENDING", 0],
    ]);
    const partner = rows[1]!.payload as { guestName: string; items: unknown[] };
    expect(partner.guestName).toBe("notify Traveller");
    expect(JSON.stringify(partner)).not.toContain(me.email); // partners see the guest by name only
  });

  it("a customer with a phone number also gets an SMS", async () => {
    const phone = phoneNumber();
    const me = await signUp("notify-sms", phone);
    const tripId = await confirmedTrip(me, "pay_at_property");
    const sms = (await rowsOfTrip(tripId)).filter((r) => r.channel === "SMS");
    expect(sms.map((r) => [r.template, r.recipient])).toEqual([["booking_confirmation", phone]]);
  });

  it("a phone number outside Nepal gets no SMS (Sparrow cannot deliver it); the email still goes", async () => {
    const me = await signUp(
      "notify-abroad",
      `+4477009${String(Math.floor(Math.random() * 1e5)).padStart(5, "0")}`,
    );
    const tripId = await confirmedTrip(me, "pay_at_property");
    expect((await rowsOfTrip(tripId)).map((r) => [r.template, r.channel])).toEqual([
      ["booking_confirmation", "EMAIL"],
      ["partner_booking_alert", "EMAIL"],
    ]);
  });

  it("an online trip is announced when it is paid, with a receipt, not when it is confirmed", async () => {
    const me = await signUp("notify-online");
    const tripId = await confirmedTrip(me, "online");
    expect(await rowsOfTrip(tripId)).toEqual([]);

    const intent = await post(me, `/api/v1/trips/${tripId}/payments/intent`, {
      gateway: "simulated",
    });
    const paymentId = (intent.body as { data: { payment: { id: string } } }).data.payment.id;
    expect((await post(me, `/api/v1/trips/${tripId}/payments/${paymentId}/confirm`)).status).toBe(
      200,
    );
    expect((await rowsOfTrip(tripId)).map((r) => r.template)).toEqual([
      "booking_confirmation",
      "partner_booking_alert",
      "payment_receipt",
    ]);
    // Confirming the same payment again (idempotent) queues nothing more.
    await post(me, `/api/v1/trips/${tripId}/payments/${paymentId}/confirm`);
    expect(await rowsOfTrip(tripId)).toHaveLength(3);
  });

  it("a rolled-back transaction leaves no notification; writing the same event twice adds nothing", async () => {
    const me = await signUp("notify-rollback");
    const tripId = await confirmedTrip(me, "pay_at_property");
    const itemIds = (await prisma.bookingItem.findMany({ where: { tripId } })).map((i) => i.id);
    await prisma.notification.deleteMany({ where: { tripId } });

    await expect(
      prisma.$transaction(async (tx) => {
        expect(await queueItemsConfirmed(tx, tripId, itemIds)).toBe(2);
        throw new Error("the business change failed");
      }),
    ).rejects.toThrow("the business change failed");
    expect(await rowsOfTrip(tripId)).toEqual([]);

    await prisma.$transaction((tx) => queueItemsConfirmed(tx, tripId, itemIds));
    await prisma.$transaction((tx) => queueItemsConfirmed(tx, tripId, itemIds));
    expect(await rowsOfTrip(tripId)).toHaveLength(2);
  });
});

describe("admin setup links are queued (gap 37) and the table guards itself", () => {
  it("creating an admin queues the link email (sensitive), and still shows the link once", async () => {
    const admin = await signUp("notify-admin");
    await prisma.user.update({
      where: { id: admin.userId },
      data: { role: "ADMIN", passwordHash: await hashPassword("a long test passphrase") },
    });
    const newEmail = `new-admin-${randomUUID().slice(0, 8)}@test.local`;
    const res = await post(admin, "/api/v1/admin/admins", {
      email: newEmail,
      fullName: "New Admin",
    });
    expect(res.status).toBe(201);
    const shown = (res.body as { data: { setupLink: { setupPath: string } } }).data.setupLink
      .setupPath;

    const row = await prisma.notification.findFirstOrThrow({
      where: { recipient: newEmail, template: "admin_setup_link" },
    });
    expect([row.status, row.sensitive, row.channel]).toEqual(["PENDING", true, "EMAIL"]);
    const setupPath = (row.payload as { setupPath: string }).setupPath;
    expect(setupPath).toMatch(/^\/admin-setup#token=[A-Za-z0-9_-]{43}$/);
    expect(shown).toBe(setupPath); // the creating admin still sees it once (owner decision)
  });

  it("the database refuses a final setup-link row that still holds the link", async () => {
    const row = await prisma.notification.create({
      data: {
        channel: "EMAIL",
        recipient: "someone@test.local",
        template: "admin_setup_link",
        payload: { setupPath: "/admin-setup#token=x" },
        sensitive: true,
      },
    });
    let constraint: string | undefined;
    try {
      await prisma.notification.update({
        where: { id: row.id },
        data: { status: "SENT", sentAt: new Date() },
      });
    } catch (err) {
      constraint = inspectDatabaseError(err)?.constraint;
    }
    expect(constraint).toBe("notifications_secret_erased_chk");
    await prisma.notification.delete({ where: { id: row.id } });
  });

  it("the database refuses a bad recipient, a FAILED row without an error, SENT without a time", async () => {
    const refused = async (data: object) => {
      try {
        await prisma.notification.create({
          data: {
            channel: "EMAIL",
            recipient: "a@test.local",
            template: "payment_receipt",
            ...data,
          },
        });
      } catch (err) {
        return inspectDatabaseError(err)?.constraint;
      }
      return "accepted";
    };
    expect(await refused({ channel: "SMS", recipient: "9812345678" })).toBe(
      "notifications_recipient_chk",
    );
    expect(await refused({ recipient: "not-an-email" })).toBe("notifications_recipient_chk");
    expect(await refused({ status: "FAILED" })).toBe("notifications_failed_error_chk");
    expect(await refused({ status: "SENT" })).toBe("notifications_sent_at_chk");
    expect(await refused({ template: "Bad Name" })).toBe("notifications_template_chk");
  });
});
