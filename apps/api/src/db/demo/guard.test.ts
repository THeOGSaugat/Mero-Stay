import { describe, expect, it } from "vitest";
import { assertSafeDemoTarget } from "./guard.js";

const NEON = "postgresql://u:p@ep-dev-branch-123456-pooler.c-9.us-east-2.aws.neon.tech/neondb";
const NEON_DIRECT = "postgresql://u:p@ep-dev-branch-123456.c-9.us-east-2.aws.neon.tech/neondb";
const LOCAL = "postgresql://u:p@localhost:5432/merostay";

describe("demo seed guard: dev databases only (allow-list)", () => {
  it("allows a local database", () => {
    expect(assertSafeDemoTarget({ DATABASE_URL: LOCAL, NODE_ENV: "development" }).label).toBe(
      "localhost/merostay",
    );
  });

  it("allows a hosted database only when it is named (endpoint id or full host), and uses the direct URL", () => {
    for (const allowed of [
      "ep-dev-branch-123456",
      "ep-dev-branch-123456.c-9.us-east-2.aws.neon.tech",
    ]) {
      const target = assertSafeDemoTarget({
        DATABASE_URL: NEON,
        DATABASE_URL_UNPOOLED: NEON_DIRECT,
        DEMO_SEED_DATABASE_HOST: allowed,
      });
      expect(target.url).toBe(NEON_DIRECT);
    }
  });

  it.each([
    ["NODE_ENV=production", { DATABASE_URL: LOCAL, NODE_ENV: "production" }],
    ["PAYMENT_MODE=production", { DATABASE_URL: LOCAL, PAYMENT_MODE: "production" }],
    ["no database", {}],
    ["a hosted database nobody named", { DATABASE_URL: NEON }],
    [
      "another Neon branch than the named one",
      { DATABASE_URL: NEON, DEMO_SEED_DATABASE_HOST: "ep-other-branch-999999" },
    ],
    [
      "an endpoint id on a look-alike domain",
      {
        DATABASE_URL: "postgresql://u:p@ep-dev-branch-123456.evil.example/neondb",
        DEMO_SEED_DATABASE_HOST: "ep-dev-branch-123456",
      },
    ],
    [
      "a name containing prod, even when named",
      {
        DATABASE_URL: "postgresql://u:p@db-prod.example.com/app",
        DEMO_SEED_DATABASE_HOST: "db-prod.example.com",
      },
    ],
    ["a production database name", { DATABASE_URL: "postgresql://u:p@localhost/merostay_prod" }],
    [
      "a direct URL pointing elsewhere",
      { DATABASE_URL: LOCAL, DATABASE_URL_UNPOOLED: NEON_DIRECT },
    ],
    [
      "two local databases that differ",
      { DATABASE_URL: LOCAL, DATABASE_URL_UNPOOLED: "postgresql://u:p@localhost:5432/other" },
    ],
    ["a host override parameter", { DATABASE_URL: `${LOCAL}?host=db.example.com` }],
  ])("refuses %s", (_name, env) => {
    expect(() => assertSafeDemoTarget(env)).toThrow(/Refusing to run/);
  });

  it("never prints credentials", () => {
    try {
      assertSafeDemoTarget({ DATABASE_URL: NEON });
    } catch (err) {
      expect((err as Error).message).not.toContain("u:p");
    }
    expect(assertSafeDemoTarget({ DATABASE_URL: LOCAL }).label).not.toContain("u:p");
  });
});
