/* eslint-disable no-console -- CLI script: prints results for a developer. */
import { runDemoCommand } from "../db/demo/cli.js";
import { seedDemoData } from "../db/demo/seed-demo.js";

/** `npm run db:seed`: the idempotent demo data (dev only; refuses anything but a dev database). */
runDemoCommand("seed", async ({ prisma, storage, data }) => {
  const summary = await seedDemoData({ prisma, storage, data, log: (m) => console.log(`  ${m}`) });
  console.log("✔ Demo data is in place:");
  console.log(JSON.stringify(summary, null, 2));
  console.log(`\nLog in as (password: see README "Demo Data"):`);
  for (const account of data.accounts.filter((a) => a.login)) {
    console.log(`  ${account.role.padEnd(8)} ${account.email}`);
  }
});
