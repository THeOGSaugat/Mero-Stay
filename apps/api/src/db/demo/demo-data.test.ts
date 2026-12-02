import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { newPasswordSchema } from "../../modules/auth/auth.schemas.js";
import { createPolicyBodySchema } from "../../modules/cancellation-policies/cancellation-policies.schemas.js";
import { detailSpecFor } from "../../modules/listings/listing-details.js";
import { DEMO_IMAGES_DIR, loadDemoData } from "./demo-data.js";

const data = loadDemoData();
const ofType = (code: string) => data.listings.filter((l) => l.listingTypeCode === code);

describe("demo catalogue", () => {
  it("has at least 7 of each vertical; every hotel has 2–3 room types", () => {
    for (const code of ["hotel", "bus_ticket", "guide_service", "tour", "activity"]) {
      expect(ofType(code).length, code).toBeGreaterThanOrEqual(7);
    }
    const routes = new Set(
      ofType("bus_ticket").map(
        (b) => `${String(b.details.originLocationId)}>${String(b.details.destinationLocationId)}`,
      ),
    );
    expect(routes.size).toBeGreaterThanOrEqual(7);
    for (const hotel of ofType("hotel")) {
      const rooms = data.listings.filter((l) => l.parent === hotel.slug).length;
      expect([2, 3], hotel.slug).toContain(rooms);
    }
  });

  it("gives every hotel 3–5 reviews", () => {
    const reviewed = data.bookings.flatMap((b) => b.items.filter((i) => i.review));
    for (const hotel of ofType("hotel")) {
      const rooms = new Set(
        data.listings.filter((l) => l.parent === hotel.slug).map((l) => l.slug),
      );
      const count = reviewed.filter((i) => rooms.has(i.listing)).length;
      expect(count, hotel.slug).toBeGreaterThanOrEqual(3);
      expect(count, hotel.slug).toBeLessThanOrEqual(5);
    }
  });

  it("customer: a reviewed past stay, a future pay-at-property one, a paid Khalti one to review", () => {
    const mine = data.bookings.filter((b) => b.customer === "customer@merostay.test");
    expect(mine).toHaveLength(3);
    const items = mine.map((b) => ({ gateway: b.gateway, ...b.items[0]! }));
    expect(items[0]).toMatchObject({ review: { rating: 5 } });
    expect(items[1]!.daysAgo).toBeLessThan(0);
    expect(items[1]!.paymentMethod).toBe("pay_at_property");
    expect(items[2]).toMatchObject({ gateway: "khalti", paymentMethod: "online" });
    expect(items[2]!.daysAgo).toBeGreaterThan(items[2]!.nights);
    expect(items[2]!.review).toBeUndefined();
  });

  it("references, policies, details, photos and the password are valid", () => {
    const slugs = new Set(data.listings.map((l) => l.slug));
    expect(slugs.size).toBe(data.listings.length);
    expect(new Set(data.bookings.map((b) => b.reference)).size).toBe(data.bookings.length);
    const places = new Set(data.locations.map((l) => l.slug));
    const emails = new Set(data.accounts.map((a) => a.email));
    for (const booking of data.bookings) {
      expect(emails).toContain(booking.customer);
      for (const item of booking.items) expect(slugs).toContain(item.listing);
    }
    for (const policy of Object.values(data.policies)) createPolicyBodySchema.parse(policy);
    for (const listing of data.listings) {
      expect(places).toContain(listing.location);
      const provider = data.providers.find((p) => p.key === listing.provider)!;
      expect(provider.policies).toContain(listing.policy);
      const details = Object.fromEntries(
        Object.entries(listing.details).map(([k, v]) => {
          if (!k.endsWith("LocationId")) return [k, v];
          expect(places).toContain(v);
          return [k, "00000000-0000-4000-8000-000000000000"];
        }),
      );
      // The same place must not be both ends of a route (the stand-in ids are equal here).
      if ("destinationLocationId" in details) {
        details.destinationLocationId = "00000000-0000-4000-8000-000000000001";
      }
      detailSpecFor(listing.listingTypeCode)!.schema.parse(details);
      for (const photo of listing.photos) {
        expect(existsSync(new URL(photo, DEMO_IMAGES_DIR)), photo).toBe(true);
      }
    }
    expect(newPasswordSchema.safeParse(data.password).success).toBe(true);
  });

  it("uses only @merostay.test accounts that the older sample seed does not use", () => {
    const sample = readFileSync(new URL("../seed.ts", import.meta.url), "utf8");
    const sampleEmails = new Set(sample.match(/[a-z0-9._+-]+@merostay\.test/g));
    expect(sampleEmails.size).toBeGreaterThan(3);
    for (const account of data.accounts) {
      expect(account.email.endsWith("@merostay.test")).toBe(true);
      expect(sampleEmails.has(account.email), account.email).toBe(false);
    }
    expect(data.accounts.filter((a) => a.login).map((a) => a.email)).toEqual([
      "admin@merostay.test",
      "partner@merostay.test",
      "customer@merostay.test",
    ]);
  });
});
