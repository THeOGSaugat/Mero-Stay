import { randomUUID } from "node:crypto";
import { pino } from "pino";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../../app.js";
import type { ErrorResponseBody } from "../../lib/errors.js";
import { createPrismaClient } from "../../lib/prisma.js";
import { testAuthConfig } from "../../testing/auth-config.js";
import { createWorld, type World } from "../../testing/fixtures.js";
import { resolveTestDatabase } from "../../testing/test-database.js";
import { NO_PAYMENTS } from "./payments.config.js";

/**
 * The DEV-ONLY payment simulator: absent (404) unless createApp is told to mount it; when mounted,
 * it records a trip's online amount as paid through the real payments service, for the trip's
 * owner only. The app here has NO gateways configured, like a developer's .env.
 */

vi.setConfig({ testTimeout: 120_000 });

const prisma = createPrismaClient(resolveTestDatabase().pooledUrl);
const deps = {
  logger: pino({ level: "silent" }),
  checkDatabase: () => Promise.resolve(),
  prisma,
  auth: testAuthConfig(),
  payments: NO_PAYMENTS,
};
const withSimulator = createApp({ ...deps, paymentSimulator: true });
const withoutSimulator = createApp(deps);
let world: World;

interface Client {
  agent: ReturnType<typeof request.agent>;
  csrfToken: string;
}

async function signUp(app: typeof withSimulator, label: string): Promise<Client> {
  const agent = request.agent(app);
  const res = await agent.post("/api/v1/auth/register").send({
    email: `${label}-${randomUUID().slice(0, 8)}@test.local`,
    password: "a long test passphrase",
    fullName: label,
  });
  expect(res.status).toBe(201);
  return { agent, csrfToken: (res.body as { data: { csrfToken: string } }).data.csrfToken };
}

const post = (as: Client, url: string, body: object = {}) =>
  as.agent.post(url).set("X-CSRF-Token", as.csrfToken).send(body);
const codeOf = (res: request.Response) => (res.body as ErrorResponseBody).error?.code;

interface Trip {
  id: string;
  status: string;
  onlinePayment: { dueMinor: string; paidMinor: string };
  items: { status: string; paymentStatus: string; money: { totalMinor: string } }[];
}
const tripOf = (res: request.Response) => (res.body as { data: Trip }).data;

/** A confirmed trip waiting for online payment: one bus seat paid online. */
async function tripAwaitingPayment(as: Client): Promise<Trip> {
  const created = await post(as, "/api/v1/trips", { currency: "NPR" });
  const id = tripOf(created).id;
  const added = await post(as, `/api/v1/trips/${id}/items`, {
    listingId: world.listings.bus.id,
    startDate: world.day(1),
    quantity: 1,
    paymentMethod: "online",
  });
  expect(added.status).toBe(201);
  const confirmed = await post(as, `/api/v1/trips/${id}/confirm`);
  expect(confirmed.status).toBe(200);
  return tripOf(confirmed);
}

let me: Client;
let stranger: Client;

beforeAll(async () => {
  world = await createWorld(prisma);
  me = await signUp(withSimulator, "sim-payer");
  stranger = await signUp(withSimulator, "sim-stranger");
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("dev payment simulator", () => {
  it("does not exist unless enabled: 404, and nothing is paid", async () => {
    const owner = await signUp(withoutSimulator, "sim-off");
    const trip = await tripAwaitingPayment(owner);
    const res = await post(owner, "/api/v1/dev/payments/simulate-success", { tripId: trip.id });
    expect([res.status, codeOf(res)]).toEqual([404, "NOT_FOUND"]);
    expect((await owner.agent.get("/api/v1/dev/payments/simulator")).status).toBe(404);
    const after = tripOf(await owner.agent.get(`/api/v1/trips/${trip.id}`));
    expect(after.onlinePayment.paidMinor).toBe("0");
    expect(after.status).toBe("PENDING");
  });

  it("marks the owner's trip paid through the payments service; repeating it changes nothing", async () => {
    expect((await me.agent.get("/api/v1/dev/payments/simulator")).body).toEqual({
      data: { enabled: true },
    });
    const trip = await tripAwaitingPayment(me);
    const due = trip.onlinePayment.dueMinor;
    expect(due).not.toBe("0");

    const res = await post(me, "/api/v1/dev/payments/simulate-success", { tripId: trip.id });
    expect(res.status).toBe(200);
    const payment = (
      res.body as { data: { payment: { status: string; capturedMinor: string; gateway: string } } }
    ).data.payment;
    expect(payment).toMatchObject({
      status: "SUCCEEDED",
      capturedMinor: due,
      gateway: "simulated",
    });

    const paid = tripOf(await me.agent.get(`/api/v1/trips/${trip.id}`));
    expect(paid.status).toBe("CONFIRMED");
    expect(paid.onlinePayment).toMatchObject({ dueMinor: "0", paidMinor: due });
    expect(paid.items.map((i) => [i.status, i.paymentStatus])).toEqual([["CONFIRMED", "PAID"]]);

    const again = await post(me, "/api/v1/dev/payments/simulate-success", { tripId: trip.id });
    expect([again.status, codeOf(again)]).toEqual([409, "NOTHING_DUE"]);
    const payments = await prisma.payment.count({
      where: { tripId: trip.id, status: "SUCCEEDED" },
    });
    expect(payments).toBe(1);
  });

  it("another user's trip is a 404; no session is a 401; no CSRF token is a 403", async () => {
    const trip = await tripAwaitingPayment(me);
    const foreign = await post(stranger, "/api/v1/dev/payments/simulate-success", {
      tripId: trip.id,
    });
    expect(foreign.status).toBe(404);
    const anonymous = await request(withSimulator)
      .post("/api/v1/dev/payments/simulate-success")
      .send({ tripId: trip.id });
    expect(anonymous.status).toBe(401);
    const noCsrf = await me.agent
      .post("/api/v1/dev/payments/simulate-success")
      .send({ tripId: trip.id });
    expect(noCsrf.status).toBe(403);
    const extra = await post(me, "/api/v1/dev/payments/simulate-success", {
      tripId: trip.id,
      amountMinor: "1",
    });
    expect(extra.status).toBe(400);
    expect(tripOf(await me.agent.get(`/api/v1/trips/${trip.id}`)).onlinePayment.paidMinor).toBe(
      "0",
    );
  });
});
