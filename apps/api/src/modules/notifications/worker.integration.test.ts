import { randomUUID } from "node:crypto";
import { pino } from "pino";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../../app.js";
import { NOTIFICATION_RETRY_DELAYS_MS } from "../../domain/notification-retry.js";
import {
  NotificationSendError,
  type EmailBody,
  type NotificationProvider,
} from "../../lib/notifications/index.js";
import { createPrismaClient } from "../../lib/prisma.js";
import { testAuthConfig } from "../../testing/auth-config.js";
import { createWorld, type World } from "../../testing/fixtures.js";
import { resolveTestDatabase } from "../../testing/test-database.js";
import { hashPassword } from "../auth/password.js";
import { simulatedPayments } from "../payments/payments.config.js";
import { runNotificationsOnce } from "../../jobs/notifications.js";

/**
 * Phase 16 (ADR 0022): the notifications worker sends each outbox row once (also with two workers
 * at once), retries transient failures, records permanent ones, takes back claims of a dead
 * worker, and erases a setup link once it is sent (gap 37).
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

/** A provider that records what it was asked to send, and can be told to fail. */
function capturingProvider(fail?: (to: string) => NotificationSendError | null) {
  const sent: { channel: "email" | "sms"; to: string; subject?: string; body: string }[] = [];
  const provider: NotificationProvider = {
    sendEmail(to: string, subject: string, body: EmailBody) {
      const err = fail?.(to);
      if (err) return Promise.reject(err);
      sent.push({ channel: "email", to, subject, body: body.text });
      return Promise.resolve({ provider: "test", providerMessageId: `t-${sent.length}` });
    },
    sendSms(to: string, body: string) {
      const err = fail?.(to);
      if (err) return Promise.reject(err);
      sent.push({ channel: "sms", to, body });
      return Promise.resolve({ provider: "test", providerMessageId: `t-${sent.length}` });
    },
  };
  return { provider, sent };
}

const render = { webUrl: "https://merostay.example" };

beforeAll(async () => {
  world = await createWorld(prisma);
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("the worker", () => {
  it("sends each due row once: SENT after the send, attempts 1; a second run sends nothing", async () => {
    const me = await signUp("worker");
    const tripId = await confirmedTrip(me, "pay_at_property");
    const { provider, sent } = capturingProvider();

    await runNotificationsOnce({ prisma, provider, render });
    const rows = await rowsOfTrip(tripId);
    expect(rows.map((r) => [r.status, r.attempts, r.provider, r.errorMessage])).toEqual([
      ["SENT", 1, "test", null],
      ["SENT", 1, "test", null],
    ]);
    expect(rows.every((r) => r.sentAt !== null && r.providerMessageId !== null)).toBe(true);
    const mine = () => sent.filter((s) => s.to === me.email || s.to === world.users.owner.email);
    const email = sent.find((s) => s.to === me.email)!;
    expect(email.subject).toMatch(/^Booking confirmed: MS-/);
    expect(email.body).toContain(`https://merostay.example/trips/${tripId}`);
    const before = mine().length;

    await runNotificationsOnce({ prisma, provider, render });
    expect(mine()).toHaveLength(before);
  });

  it("two workers at once send every row exactly once (FOR UPDATE SKIP LOCKED)", async () => {
    const trips: string[] = [];
    for (let i = 0; i < 4; i++)
      trips.push(await confirmedTrip(await signUp(`race${i}`), "pay_at_property"));
    const { provider, sent } = capturingProvider();
    await Promise.all([
      runNotificationsOnce({ prisma, provider, render }, { batchSize: 2 }),
      runNotificationsOnce({ prisma, provider, render }, { batchSize: 2 }),
    ]);
    const ids = (await prisma.notification.findMany({ where: { tripId: { in: trips } } })).map(
      (r) => [r.status, r.attempts],
    );
    expect(ids).toHaveLength(8);
    expect(ids.every(([status, attempts]) => status === "SENT" && attempts === 1)).toBe(true);
    const customerEmails = sent.filter((s) => s.subject?.startsWith("Booking confirmed"));
    const perRecipient = new Map<string, number>();
    for (const s of customerEmails) perRecipient.set(s.to, (perRecipient.get(s.to) ?? 0) + 1);
    expect([...perRecipient.values()].every((n) => n === 1)).toBe(true);
  });

  it("a permanent failure: FAILED with the error recorded, never retried", async () => {
    const me = await signUp("fail-permanent");
    const tripId = await confirmedTrip(me, "pay_at_property");
    const { provider } = capturingProvider((to) =>
      to === me.email ? new NotificationSendError("SES MessageRejected (HTTP 400)", true) : null,
    );
    await runNotificationsOnce({ prisma, provider, render });
    const row = (await rowsOfTrip(tripId)).find((r) => r.template === "booking_confirmation")!;
    expect([row.status, row.attempts, row.errorMessage, row.sentAt]).toEqual([
      "FAILED",
      1,
      "SES MessageRejected (HTTP 400)",
      null,
    ]);
  });

  it("a transient failure is retried later, then FAILED after the 5th attempt", async () => {
    const me = await signUp("fail-transient");
    const tripId = await confirmedTrip(me, "pay_at_property");
    const failing = capturingProvider((to) =>
      to === me.email ? new NotificationSendError("Sparrow SMS could not be reached", false) : null,
    );
    const row = async () =>
      (await rowsOfTrip(tripId)).find((r) => r.template === "booking_confirmation")!;

    let clock = new Date();
    await runNotificationsOnce({ prisma, provider: failing.provider, render, now: () => clock });
    let r = await row();
    expect([r.status, r.attempts, r.errorMessage]).toEqual([
      "PENDING",
      1,
      "Sparrow SMS could not be reached",
    ]);
    expect(r.nextAttemptAt.getTime()).toBe(clock.getTime() + NOTIFICATION_RETRY_DELAYS_MS[0]!);

    // Not due yet: nothing happens.
    await runNotificationsOnce({ prisma, provider: failing.provider, render, now: () => clock });
    expect((await row()).attempts).toBe(1);

    for (let attempt = 2; attempt <= 5; attempt++) {
      clock = new Date(clock.getTime() + 3 * 60 * 60_000);
      await runNotificationsOnce({ prisma, provider: failing.provider, render, now: () => clock });
    }
    r = await row();
    expect([r.status, r.attempts, r.errorMessage]).toEqual([
      "FAILED",
      5,
      "Sparrow SMS could not be reached",
    ]);
  });

  it("a claim left by a dead worker is taken back after 15 minutes and sent", async () => {
    const me = await signUp("stale");
    const tripId = await confirmedTrip(me, "pay_at_property");
    const old = new Date(Date.now() - 20 * 60_000);
    await prisma.notification.updateMany({
      where: { tripId },
      data: { status: "PROCESSING", lockedAt: old, attempts: 1 },
    });
    const { provider } = capturingProvider();
    const result = await runNotificationsOnce({ prisma, provider, render });
    expect(result.reclaimed).toBeGreaterThanOrEqual(2);
    expect((await rowsOfTrip(tripId)).map((r) => [r.status, r.attempts])).toEqual([
      ["SENT", 2],
      ["SENT", 2],
    ]);
  });
});

describe("admin setup links are emailed (gap 37)", () => {
  it("creating an admin queues the link; once sent, the link is erased from the row", async () => {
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

    const { provider, sent } = capturingProvider();
    await runNotificationsOnce({ prisma, provider, render });
    const email = sent.find((s) => s.to === newEmail)!;
    expect(email.subject).toBe("Set up your MeroStay admin account");
    expect(email.body).toContain(`https://merostay.example${setupPath}`);
    const after = await prisma.notification.findUniqueOrThrow({ where: { id: row.id } });
    expect([after.status, after.payload]).toEqual(["SENT", {}]);
  });
});
