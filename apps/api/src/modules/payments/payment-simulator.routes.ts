import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { limitPerClient } from "../../lib/limit-per-client.js";
import { createSimulatedAdapter } from "../../lib/payment-gateways/index.js";
import type { PrismaClient } from "../../generated/prisma/client.js";
import type { AuthMiddleware } from "../auth/auth.middleware.js";
import { currentUser } from "../auth/auth-context.js";
import type { PaymentsConfig } from "./payments.config.js";
import { serializeConfirmation } from "./payments.serializers.js";
import { createPaymentsService } from "./payments.service.js";

/**
 * DEV ONLY: the payment simulator. Mounted by createApp ONLY when paymentSimulatorEnabled(env) is
 * true (NODE_ENV is not production and PAYMENT_SIMULATOR_ENABLED=true); otherwise these paths do
 * not exist and answer 404 like any unknown path.
 *
 * Real gateways cannot send a customer back to localhost, so this stands in for one: it starts a
 * payment intent for exactly what the trip owes online and records it as captured through the
 * same service code a verified gateway callback uses (amounts from the server, allocations,
 * item and trip status, database guards). Nothing about eSewa or Khalti is faked: the payment is
 * recorded with the "simulated" gateway. Authenticated, CSRF-checked, owner-scoped (another
 * user's trip is a 404).
 */

const simulateBodySchema = z.strictObject({ tripId: z.uuid() });

export interface PaymentSimulatorRouterDeps {
  prisma: PrismaClient;
  now: () => Date;
  /** The app's real payment settings; the simulated gateway is added for this router only. */
  payments: PaymentsConfig;
  auth: AuthMiddleware;
}

export function createPaymentSimulatorRouter(deps: PaymentSimulatorRouterDeps): Router {
  const service = createPaymentsService({
    prisma: deps.prisma,
    now: deps.now,
    config: {
      ...deps.payments,
      gateways: { ...deps.payments.gateways, simulated: createSimulatedAdapter() },
    },
  });
  const guard = [deps.auth.loadSession, deps.auth.requireAuth];
  const router = Router();

  /** Lets the web app show its dev button only when the simulator exists. */
  const status: RequestHandler = (_req, res) => {
    res.json({ data: { enabled: true } });
  };

  const simulateSuccess: RequestHandler = async (req, res) => {
    const { tripId } = simulateBodySchema.parse(req.body ?? {});
    const userId = currentUser(req).id;
    const intent = await service.createIntent(tripId, userId, "simulated");
    const confirmation = await service.confirmPayment(tripId, userId, intent.payment.id, {
      outcome: "succeeded",
    });
    res.json(serializeConfirmation(confirmation));
  };

  router.get("/dev/payments/simulator", guard, status);
  router.post(
    "/dev/payments/simulate-success",
    guard,
    deps.auth.requireCsrf,
    limitPerClient({ limit: 30, windowMs: 60_000 }),
    simulateSuccess,
  );
  return router;
}
