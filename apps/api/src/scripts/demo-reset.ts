/* eslint-disable no-console -- CLI script: prints results for a developer. */
import { runDemoCommand } from "../db/demo/cli.js";
import { resetDemoData } from "../db/demo/reset-demo.js";

/** `npm run db:seed:reset`: removes the demo data only (dev only; refuses anything else). */
runDemoCommand("reset", async ({ prisma, storage, data }) => {
  const summary = await resetDemoData({ prisma, storage, data });
  console.log("✔ Demo data removed:");
  console.log(JSON.stringify(summary, null, 2));
  if (summary.keptAccounts.length > 0) {
    console.log("Kept accounts (other data still refers to them):", summary.keptAccounts);
  }
});
