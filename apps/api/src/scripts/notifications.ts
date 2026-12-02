import { loadEnvFileIfPresent, notificationsConfigFromEnv, parseEnv } from "../config/env.js";
import { runNotificationsOnce, startNotificationsLoop } from "../jobs/notifications.js";
import { createLogger } from "../lib/logger.js";
import { createNotificationProvider } from "../lib/notifications/index.js";
import { createPrismaClient } from "../lib/prisma.js";

/**
 * Notifications worker entry point (Phase 16, ADR 0022).
 *
 *   npm run jobs:notifications          send what is due once and exit (cron / a scheduler)
 *   npm run jobs:notifications:watch    run now and every NOTIFICATIONS_INTERVAL_SECONDS (worker)
 *
 * Production (after `npm run build`): `node apps/api/dist/scripts/notifications.js [--watch]`.
 * Needs DATABASE_URL and, in production, the SES and Sparrow settings (or NOTIFICATIONS_MODE=log).
 * Outside production nothing is sent: messages are written to the log. Exit code 1 if a one-off
 * run fails. Several workers may run at once (rows are claimed with SKIP LOCKED).
 */
async function main(): Promise<void> {
  loadEnvFileIfPresent();
  const env = parseEnv(process.env);
  const logger = createLogger(env);
  const prisma = createPrismaClient(env.DATABASE_URL);
  const config = notificationsConfigFromEnv(env);
  const deps = {
    prisma,
    provider: createNotificationProvider(config.delivery, logger),
    render: { webUrl: config.webUrl },
    logger,
  };
  logger.info(
    {
      delivery: config.delivery.mode,
      redacted: config.delivery.mode === "log" && config.delivery.redact,
    },
    "notifications: delivery",
  );

  if (!process.argv.includes("--watch")) {
    try {
      logger.info(await runNotificationsOnce(deps), "notifications: done");
    } catch (err) {
      logger.error({ err }, "notifications: failed");
      process.exitCode = 1;
    } finally {
      await prisma.$disconnect();
    }
    return;
  }

  logger.info({ intervalSeconds: config.intervalMs / 1000 }, "notifications: worker started");
  const loop = startNotificationsLoop(deps, config.intervalMs);
  const shutdown = (signal: NodeJS.Signals): void => {
    logger.info({ signal }, "notifications: stopping");
    void loop
      .stop()
      .then(() => prisma.$disconnect())
      .finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

await main();
