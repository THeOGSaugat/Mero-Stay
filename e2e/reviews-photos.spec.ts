import { crc32, deflateSync } from "node:zlib";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

/**
 * Phase 15 journeys (ADR 0021; disposable database only, seeded per project by e2e-world.ts):
 * - a customer whose stay is over writes a review; the listing shows the rating and the review;
 * - the partner uploads a photo; the listing page shows it instead of the illustration;
 * - an admin hides the review; it leaves the listing and its rating.
 *
 * Serial, with one login per account and project (the API's per-client login limit is real).
 */

interface ProjectWorld {
  partnerEmail: string;
  customerEmail: string;
  adminEmail: string;
  roomId: string;
  roomTitle: string;
  tripId: string;
}

interface World {
  phase15Password: string;
  phase15: { desktop: ProjectWorld; mobile: ProjectWorld };
}

const world: World | null = process.env.E2E_WORLD
  ? (JSON.parse(process.env.E2E_WORLD) as World)
  : null;

const projectOf = (name: string): "desktop" | "mobile" =>
  name.startsWith("mobile") ? "mobile" : "desktop";

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([length, body, crc]);
}

/** A small valid PNG (forest green). */
function png(): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(4, 0);
  ihdr.writeUInt32BE(4, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.from([0, ...Array.from({ length: 4 }, () => [27, 67, 50]).flat()]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(Buffer.concat([row, row, row, row]))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** The rendered listing: a role query skips React's hidden streaming container. */
const listingArticle = (page: Page) => page.getByRole("article");

/** The rendered Reviews section (not a streaming placeholder React swaps in a moment later). */
const reviewsRegion = (page: Page) => page.getByRole("region", { name: "Reviews" });

async function login(page: Page, email: string, password: string, next: string): Promise<void> {
  await page.goto(`/login?next=${encodeURIComponent(next)}`);
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page).toHaveURL(new RegExp(next.replace(/[/?]/g, "\\$&")));
}

test.describe("Phase 15: reviews and listing photos", () => {
  test.skip(!world, "Set E2E_DATABASE_URL to a disposable database to run these journeys.");
  test.describe.configure({ mode: "serial" });

  let p: ProjectWorld;
  let contexts: BrowserContext[] = [];
  let customer: Page;
  let partner: Page;
  let admin: Page;

  test.beforeAll(async ({ browser }, testInfo) => {
    p = world!.phase15[projectOf(testInfo.project.name)];
    contexts = await Promise.all([1, 2, 3].map(() => browser.newContext(testInfo.project.use)));
    [customer, partner, admin] = (await Promise.all(contexts.map((c) => c.newPage()))) as [
      Page,
      Page,
      Page,
    ];
    await login(customer, p.customerEmail, world!.phase15Password, `/trips/${p.tripId}`);
    await login(partner, p.partnerEmail, world!.phase15Password, "/partner");
    await login(admin, p.adminEmail, world!.phase15Password, "/admin");
  });

  test.afterAll(async () => {
    await Promise.all(contexts.map((c) => c.close()));
  });

  test("a customer whose stay is over writes a review; the listing shows it and the rating", async () => {
    await customer.goto(`/trips/${p.tripId}`);
    const item = customer.getByTestId("trip-item");
    await item.getByTestId("review-start").click();
    await item.getByLabel("4 stars").check();
    await item.getByLabel("Title (optional)").fill("Quiet room by the lake");
    await item.getByLabel("Your review (optional)").fill("Clean, warm and friendly hosts.");
    await item.getByTestId("review-submit").click();
    await expect(item.getByTestId("item-review")).toContainText("4 out of 5");

    await customer.goto(`/listings/${p.roomId}`);
    await expect(listingArticle(customer).getByTestId("listing-rating")).toContainText(
      "4.0 out of 5 · 1 review",
    );
    const review = reviewsRegion(customer).getByTestId("listing-review");
    await expect(review).toContainText("Quiet room by the lake");
    await expect(review).toContainText("Asha G.");
  });

  test("the partner uploads a photo; the listing page shows it instead of the illustration", async () => {
    await partner.goto(`/partner/listings/${p.roomId}`);
    await partner.getByTestId("partner-photo-upload").setInputFiles({
      name: "room.png",
      mimeType: "image/png",
      buffer: png(),
    });
    await expect(partner.getByText("Photo added.")).toBeVisible();
    await expect(partner.getByTestId("partner-photo")).toHaveCount(1);
    await expect(partner.getByTestId("partner-photo")).toContainText("Main photo");

    await customer.goto(`/listings/${p.roomId}`);
    const banner = customer.getByRole("img", { name: `Photo of ${p.roomTitle}` });
    await expect(banner).toBeVisible();
    await expect(customer.getByText("Illustrative photo")).toHaveCount(0);
    const src = await banner.getAttribute("src");
    const res = await customer.request.get(src!);
    expect([res.status(), res.headers()["content-type"]]).toEqual([200, "image/png"]);
  });

  test("an admin hides the review; it leaves the listing and its rating", async () => {
    await admin.goto("/admin/reviews");
    const card = admin.getByTestId("admin-review").filter({ hasText: p.roomTitle });
    await card.getByLabel("Why hide it").fill("Test: hidden by the E2E journey");
    await card.getByRole("button", { name: "Hide review" }).click();
    await admin.getByRole("button", { name: "Hidden", exact: true }).click();
    await expect(admin.getByTestId("admin-review").filter({ hasText: p.roomTitle })).toContainText(
      "Hidden: Test: hidden by the E2E journey",
    );

    await customer.goto(`/listings/${p.roomId}`);
    await expect(reviewsRegion(customer).getByTestId("listing-reviews-summary")).toContainText(
      "No reviews yet",
    );
    await expect(listingArticle(customer).getByTestId("listing-rating")).toHaveCount(0);
  });
});
