import { describe, expect, it } from "vitest";
import { PRODUCTION_NOTIFICATIONS_ENV, PRODUCTION_PAYMENT_ENV } from "../testing/production-env.js";
import { parseEnv } from "./env.js";

const validUrl =
  "postgresql://user:s3cret-pass@ep-test-pooler.eu-central-1.aws.neon.tech/db?sslmode=require";

describe("parseEnv", () => {
  it("applies defaults when only DATABASE_URL is provided", () => {
    expect(parseEnv({ DATABASE_URL: validUrl })).toEqual({
      NODE_ENV: "development",
      PORT: 4000,
      LOG_LEVEL: "info",
      DATABASE_URL: validUrl,
      SESSION_TTL_HOURS: 168,
      HOLD_RELEASE_INTERVAL_SECONDS: 60,
      NOTIFICATIONS_INTERVAL_SECONDS: 15,
    });
  });

  it("coerces PORT from a string", () => {
    expect(parseEnv({ DATABASE_URL: validUrl, PORT: "8080" }).PORT).toBe(8080);
  });

  it("rejects a missing DATABASE_URL", () => {
    expect(() => parseEnv({})).toThrow(/DATABASE_URL: is required/);
  });

  it("rejects a non-PostgreSQL DATABASE_URL without echoing its value", () => {
    const badUrl = "mysql://root:topsecret@localhost/db";
    let message = "";
    try {
      parseEnv({ DATABASE_URL: badUrl });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/DATABASE_URL: must be a postgresql:\/\/ connection string/);
    expect(message).not.toContain("topsecret");
  });

  it("requires sslmode in production without echoing the URL", () => {
    const noSsl = "postgresql://user:s3cret-pass@host.example/db";
    let message = "";
    try {
      parseEnv({ DATABASE_URL: noSsl, NODE_ENV: "production" });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/DATABASE_URL: must include sslmode=require in production/);
    expect(message).not.toContain("s3cret-pass");
  });

  it("allows a URL without sslmode outside production (CI database)", () => {
    const noSsl = "postgresql://user:pw@localhost/db";
    expect(parseEnv({ DATABASE_URL: noSsl, NODE_ENV: "test" }).DATABASE_URL).toBe(noSsl);
  });

  it("accepts sslmode=require in production (with the proxy chain stated)", () => {
    expect(
      parseEnv({
        DATABASE_URL: validUrl,
        NODE_ENV: "production",
        TRUST_PROXY_HOPS: "1",
        TRUST_PROXY_ADDRESSES: "loopback",
        STORAGE_DRIVER: "local",
        STORAGE_LOCAL_DIR: "/var/lib/merostay/documents",
        ...PRODUCTION_PAYMENT_ENV,
        ...PRODUCTION_NOTIFICATIONS_ENV,
      }).NODE_ENV,
    ).toBe("production");
  });

  it.each([
    ["PORT", "not-a-number"],
    ["PORT", "70000"],
    ["NODE_ENV", "staging"],
    ["LOG_LEVEL", "verbose"],
  ])("rejects invalid %s=%s", (key, value) => {
    expect(() => parseEnv({ DATABASE_URL: validUrl, [key]: value })).toThrow(
      new RegExp(`- ${key}:`),
    );
  });
});
