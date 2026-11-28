/* eslint-disable no-console -- CLI helper: prints results for a developer. */
import { loadEnvFileIfPresent, parseEnv, storageConfigFromEnv } from "../../config/env.js";
import { resolveDirectUrl } from "../../config/database-url.js";
import { createPrismaClient } from "../../lib/prisma.js";
import { createDocumentStorage, type DocumentStorage } from "../../lib/storage/index.js";
import type { PrismaClient } from "../../generated/prisma/client.js";
import { loadDemoData, type DemoData } from "./demo-data.js";
import { assertSafeDemoTarget } from "./guard.js";

/**
 * Runs a demo command: the guard FIRST (before any connection), then the app's own configuration
 * for the database and the storage (so the dev API serves the same files).
 */
export function runDemoCommand(
  name: "seed" | "reset",
  run: (deps: { prisma: PrismaClient; storage: DocumentStorage; data: DemoData }) => Promise<void>,
): void {
  async function main(): Promise<void> {
    loadEnvFileIfPresent();
    const direct = resolveDirectUrl(process.env);
    const target = assertSafeDemoTarget({
      ...process.env,
      ...(direct ? { DATABASE_URL_UNPOOLED: direct } : {}),
    });
    const env = parseEnv(process.env);
    console.log(`Demo ${name} on ${target.label}`);
    const prisma = createPrismaClient(target.url);
    try {
      const storage = createDocumentStorage(storageConfigFromEnv(env));
      await run({ prisma, storage, data: loadDemoData() });
    } finally {
      await prisma.$disconnect();
    }
  }
  main().catch((err: unknown) => {
    console.error(`✖ ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
