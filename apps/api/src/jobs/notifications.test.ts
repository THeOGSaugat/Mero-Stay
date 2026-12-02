import { describe, expect, it } from "vitest";
import type { PrismaClient } from "../generated/prisma/client.js";
import { NotificationSendError, type NotificationProvider } from "../lib/notifications/index.js";
import { processClaimed } from "./notifications.js";

/** The "record the result" step, against a stand-in for Prisma (the database flow is in
 * modules/notifications/notifications.integration.test.ts). */

function fakePrisma() {
  const updates: { where: unknown; data: Record<string, unknown> }[] = [];
  const prisma = {
    notification: {
      updateMany: (args: { where: unknown; data: Record<string, unknown> }) => {
        updates.push(args);
        return Promise.resolve({ count: 1 });
      },
    },
  } as unknown as PrismaClient;
  return { prisma, updates };
}

const row = {
  id: "11111111-2222-4333-8444-555555555555",
  channel: "EMAIL" as const,
  recipient: "new-admin@example.com",
  template: "admin_setup_link",
  payload: {
    fullName: "New Admin",
    setupPath: `/admin-setup#token=${"a".repeat(43)}`,
    expiresAt: "2026-12-14T08:20:00.000Z",
  },
  attempts: 1,
  sensitive: true,
};
const render = { webUrl: "https://merostay.example" };
const at = new Date("2026-12-13T08:20:00.000Z");
const provider = (fail?: NotificationSendError): NotificationProvider => ({
  sendEmail: () =>
    fail ? Promise.reject(fail) : Promise.resolve({ provider: "test", providerMessageId: "m-1" }),
  sendSms: () => Promise.resolve({ provider: "test", providerMessageId: "m-2" }),
});

describe("recording a send", () => {
  it("SENT only after the provider accepted it; only a row this worker still holds; secret erased", async () => {
    const { prisma, updates } = fakePrisma();
    expect(await processClaimed(row, { prisma, provider: provider(), render, now: () => at })).toBe(
      "sent",
    );
    expect(updates).toEqual([
      {
        where: { id: row.id, status: "PROCESSING" },
        data: expect.objectContaining({
          status: "SENT",
          sentAt: at,
          provider: "test",
          providerMessageId: "m-1",
          payload: {},
        }) as unknown,
      },
    ]);
  });

  it("a failed send is never marked SENT: retry later, or FAILED with the secret erased", async () => {
    const transient = fakePrisma();
    const err = new NotificationSendError("SES ThrottlingException (HTTP 429)", false);
    expect(
      await processClaimed(row, {
        prisma: transient.prisma,
        provider: provider(err),
        render,
        now: () => at,
      }),
    ).toBe("retrying");
    expect(transient.updates[0]!.data).toMatchObject({
      status: "PENDING",
      errorMessage: "SES ThrottlingException (HTTP 429)",
      nextAttemptAt: new Date(at.getTime() + 60_000),
    });
    expect(transient.updates[0]!.data).not.toHaveProperty("payload"); // kept for the retry

    const last = fakePrisma();
    expect(
      await processClaimed(
        { ...row, attempts: 5 },
        { prisma: last.prisma, provider: provider(err), render, now: () => at },
      ),
    ).toBe("failed");
    expect(last.updates[0]!.data).toMatchObject({ status: "FAILED", payload: {} });
  });

  it("a payload that does not fit its template fails at once, without calling the provider", async () => {
    const { prisma, updates } = fakePrisma();
    let called = false;
    const watching: NotificationProvider = {
      sendEmail: () => {
        called = true;
        return Promise.resolve({ provider: "test", providerMessageId: null });
      },
      sendSms: () => Promise.resolve({ provider: "test", providerMessageId: null }),
    };
    const broken = { ...row, payload: { fullName: "x" } };
    expect(
      await processClaimed(broken, { prisma, provider: watching, render, now: () => at }),
    ).toBe("failed");
    expect(called).toBe(false);
    expect(updates[0]!.data).toMatchObject({
      status: "FAILED",
      errorMessage: "Template: payload does not fit template admin_setup_link",
    });
  });
});
