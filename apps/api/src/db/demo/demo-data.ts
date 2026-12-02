import { readFileSync } from "node:fs";
import { z } from "zod";

/**
 * The demo catalogue (demo-data.json): accounts, locations, providers, listings and bookings of
 * the dev-only demo seed. Data, not code: type and amenity codes live in the JSON (ADR 0013 and
 * 0021). Listings, details, policies and amenities are validated again by the app's own schemas
 * and services when seeded.
 */

const account = z.object({
  email: z.email().endsWith("@merostay.test"),
  fullName: z.string().min(1),
  role: z.enum(["ADMIN", "PARTNER", "CUSTOMER"]),
  /** Accounts that can log in get the demo password; the others have none. */
  login: z.boolean(),
});

const location = z.object({
  slug: z.string(),
  name: z.string(),
  kind: z.enum(["COUNTRY", "PROVINCE", "DISTRICT", "MUNICIPALITY", "AREA", "POINT_OF_INTEREST"]),
  parent: z.string().nullable(),
});

const provider = z.object({
  key: z.string(),
  ownerEmail: z.email(),
  providerTypeCode: z.string(),
  name: z.string(),
  description: z.string(),
  bank: z.object({ bankName: z.string(), accountName: z.string(), accountNumber: z.string() }),
  policies: z.array(z.string()),
});

const listing = z.object({
  /** Stable key of the row: re-running finds it by this. Starts with "demo-". */
  slug: z.string().startsWith("demo-"),
  provider: z.string(),
  listingTypeCode: z.string(),
  parent: z.string().optional(),
  title: z.string(),
  location: z.string(),
  addressLine: z.string().optional(),
  description: z.string(),
  priceMinor: z.string().regex(/^[1-9]\d*$/),
  serviceChargeRateBps: z.number().int(),
  taxRateBps: z.number().int(),
  policy: z.string(),
  amenities: z.array(z.string()),
  photos: z.array(z.string()),
  /** Units on sale per date; 0 for containers (a hotel groups its rooms). */
  capacity: z.number().int().min(0),
  details: z.record(z.string(), z.unknown()),
  attributes: z.record(z.string(), z.unknown()).optional(),
});

const bookingItem = z.object({
  listing: z.string(),
  /** Days before today the service starts (negative: in the future). */
  daysAgo: z.number().int(),
  nights: z.number().int().min(1),
  quantity: z.number().int().min(1),
  paymentMethod: z.enum(["online", "pay_at_property"]),
  /** Whether the provider records a finished pay-at-property booking as paid. */
  settle: z.boolean(),
  review: z
    .object({ rating: z.number().int().min(1).max(5), title: z.string(), body: z.string() })
    .optional(),
});

const booking = z.object({
  /** Stable trip reference: re-running finds the trip by this. */
  reference: z.string().startsWith("MS-DEMO"),
  customer: z.email(),
  gateway: z.enum(["khalti", "simulated"]).optional(),
  items: z.array(bookingItem).min(1),
});

const demoDataSchema = z.object({
  password: z.string().min(12),
  accounts: z.array(account),
  locations: z.array(location),
  policies: z.record(z.string(), z.record(z.string(), z.unknown())),
  providers: z.array(provider),
  pendingProvider: z.object({
    ownerEmail: z.email(),
    providerTypeCode: z.string(),
    legalName: z.string(),
    displayName: z.string(),
    description: z.string(),
    addressLine: z.string(),
    panNumber: z.string(),
  }),
  listings: z.array(listing),
  bookings: z.array(booking),
});

export type DemoData = z.infer<typeof demoDataSchema>;
export type DemoListing = DemoData["listings"][number];
export type DemoBooking = DemoData["bookings"][number];

export function loadDemoData(): DemoData {
  const raw = readFileSync(new URL("./demo-data.json", import.meta.url), "utf8");
  return demoDataSchema.parse(JSON.parse(raw));
}

export const DEMO_IMAGES_DIR = new URL("./images/", import.meta.url);
