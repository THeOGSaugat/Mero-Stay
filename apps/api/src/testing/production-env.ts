/**
 * The payment settings a valid production environment needs since Phase 11 (ADR 0017), for
 * tests that parse one. Placeholder values only: no real gateway key.
 */
export const PRODUCTION_PAYMENT_ENV = {
  PAYMENT_GATEWAYS: "khalti",
  PAYMENT_MODE: "production",
  KHALTI_SECRET_KEY: "test-only-placeholder-key",
  PUBLIC_WEB_URL: "https://merostay.example",
} as const;

/**
 * The notification settings a valid production environment needs since Phase 16 (ADR 0022), for
 * tests that parse one. Placeholder values only: no real AWS key or Sparrow token.
 */
export const PRODUCTION_NOTIFICATIONS_ENV = {
  AWS_REGION: "ap-south-1",
  SES_FROM_EMAIL: "MeroStay <no-reply@merostay.example>",
  SPARROW_SMS_TOKEN: "test-only-placeholder-token",
  SPARROW_SMS_FROM: "TheAlert",
} as const;
