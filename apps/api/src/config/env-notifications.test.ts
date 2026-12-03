import { describe, expect, it } from "vitest";
import { PRODUCTION_PAYMENT_ENV } from "../testing/production-env.js";
import { notificationsAreLive, notificationsConfigFromEnv, parseEnv } from "./env.js";

const url =
  "postgresql://user:s3cret-pass@ep-test-pooler.eu-central-1.aws.neon.tech/db?sslmode=require";
const production = {
  DATABASE_URL: url,
  NODE_ENV: "production",
  TRUST_PROXY_HOPS: "1",
  TRUST_PROXY_ADDRESSES: "loopback",
  STORAGE_DRIVER: "local",
  STORAGE_LOCAL_DIR: "/var/lib/merostay/documents",
  ...PRODUCTION_PAYMENT_ENV,
};
// Placeholders only (never real keys).
const live = {
  AWS_REGION: "ap-south-1",
  SES_FROM_EMAIL: "MeroStay <no-reply@merostay.example>",
  SPARROW_SMS_TOKEN: "placeholder-sparrow-token",
  SPARROW_SMS_FROM: "TheAlert",
};
const issues = (env: Record<string, string>) => {
  try {
    parseEnv(env);
    return "";
  } catch (err) {
    return (err as Error).message;
  }
};

describe("notification delivery settings (ADR 0022)", () => {
  it("outside production the log adapter is always used, even with NOTIFICATIONS_MODE=live and keys", () => {
    for (const NODE_ENV of ["development", "test"]) {
      const env = parseEnv({ DATABASE_URL: url, NODE_ENV, NOTIFICATIONS_MODE: "live", ...live });
      expect(notificationsAreLive(env)).toBe(false);
      expect(notificationsConfigFromEnv(env).delivery).toEqual({ mode: "log", redact: false });
    }
    const dev = notificationsConfigFromEnv(parseEnv({ DATABASE_URL: url }));
    expect(dev).toEqual({
      delivery: { mode: "log", redact: false },
      webUrl: "http://localhost:3000",
      intervalMs: 15_000,
    });
  });

  it("production sends for real by default and refuses to start without SES and Sparrow settings", () => {
    const message = issues(production);
    for (const key of ["AWS_REGION", "SES_FROM_EMAIL", "SPARROW_SMS_TOKEN", "SPARROW_SMS_FROM"]) {
      expect(message).toMatch(new RegExp(`${key}: is required to send notifications`));
    }
    const env = parseEnv({ ...production, ...live });
    const config = notificationsConfigFromEnv(env);
    expect(config.delivery).toMatchObject({
      mode: "live",
      ses: { region: "ap-south-1", fromEmail: "MeroStay <no-reply@merostay.example>" },
      sparrow: { from: "TheAlert", apiUrl: "https://api.sparrowsms.com/v2/sms/" },
    });
    expect(config.webUrl).toBe("https://merostay.example");
  });

  it("production with NOTIFICATIONS_MODE=log needs no keys and logs without bodies", () => {
    const env = parseEnv({ ...production, NOTIFICATIONS_MODE: "log" });
    expect(notificationsConfigFromEnv(env).delivery).toEqual({ mode: "log", redact: true });
  });

  it("AWS keys come as a pair; the Sparrow URL override is refused in production; bad values refused", () => {
    expect(issues({ DATABASE_URL: url, AWS_ACCESS_KEY_ID: "AKIAPLACEHOLDER0001" })).toMatch(
      /AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY must be set together/,
    );
    expect(
      issues({ ...production, ...live, SPARROW_SMS_API_URL: "http://localhost:4190/" }),
    ).toMatch(/SPARROW_SMS_API_URL: is for tests only/);
    expect(issues({ DATABASE_URL: url, NOTIFICATIONS_MODE: "email" })).toMatch(
      /NOTIFICATIONS_MODE/,
    );
    expect(issues({ DATABASE_URL: url, AWS_REGION: "mumbai" })).toMatch(/AWS_REGION/);
  });

  it("never echoes a secret in its messages", () => {
    const message = issues({
      ...production,
      AWS_ACCESS_KEY_ID: "AKIAPLACEHOLDER0001",
      SPARROW_SMS_TOKEN: "placeholder-sparrow-token",
    });
    expect(message).not.toContain("AKIAPLACEHOLDER0001");
    expect(message).not.toContain("placeholder-sparrow-token");
  });
});
