-- Phase 16 (ADR 0022): the notifications table (created in Phase 2, never written to by the
-- application) becomes the transactional outbox for email (Amazon SES) and SMS (Sparrow SMS).
-- Rows are written in the same transaction as the business change; a worker claims due rows with
-- FOR UPDATE SKIP LOCKED, sends them and records the result.

-- Statuses: PENDING (waiting, maybe for a retry) → PROCESSING (claimed by a worker) → SENT, or
-- FAILED after the last attempt. DELIVERED stays for future delivery receipts (gap 44).
ALTER TYPE "notification_status" RENAME VALUE 'QUEUED' TO 'PENDING';
ALTER TYPE "notification_status" ADD VALUE 'PROCESSING' AFTER 'PENDING';
ALTER TABLE "notifications" ALTER COLUMN "status" SET DEFAULT 'PENDING';

-- Rows written before the outbox existed (only the Phase 2 sample seed's placeholder, whose
-- template was never real) must never be sent now: they are closed as FAILED, with the reason.
UPDATE "notifications"
SET "status" = 'FAILED',
    "error_message" = 'Written before the notification outbox existed (Phase 16); never sent'
WHERE "status" = 'PENDING';

-- The adapter that sent the row ("ses", "sparrow", "log") is known only once it is sent.
ALTER TABLE "notifications" ALTER COLUMN "provider" DROP NOT NULL;

ALTER TABLE "notifications"
    ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    ADD COLUMN "locked_at" TIMESTAMPTZ(3),
    ADD COLUMN "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    -- One row per event and recipient: writing the same event twice adds nothing.
    ADD COLUMN "dedupe_key" TEXT,
    -- The payload holds a secret (an admin setup link): erased once the row is final.
    ADD COLUMN "sensitive" BOOLEAN NOT NULL DEFAULT false;

CREATE UNIQUE INDEX "notifications_dedupe_key_key" ON "notifications"("dedupe_key");

-- What the worker scans: due PENDING rows (status, then time). Also serves lookups by status alone.
DROP INDEX "notifications_status_idx";
CREATE INDEX "notifications_status_next_attempt_at_idx" ON "notifications"("status", "next_attempt_at");

ALTER TABLE "notifications"
    ADD CONSTRAINT "notifications_attempts_chk" CHECK ("attempts" BETWEEN 0 AND 20),
    ADD CONSTRAINT "notifications_template_chk" CHECK ("template" ~ '^[a-z][a-z0-9_]{1,63}$'),
    ADD CONSTRAINT "notifications_recipient_chk" CHECK (
        ("channel" = 'EMAIL' AND "recipient" ~ '^[^@\s]+@[^@\s]+$' AND length("recipient") <= 320)
        OR ("channel" = 'SMS' AND "recipient" ~ '^\+[1-9][0-9]{7,14}$')
    ),
    -- Sent exactly when it has a sent time.
    ADD CONSTRAINT "notifications_sent_at_chk" CHECK (
        ("status" IN ('SENT', 'DELIVERED')) = ("sent_at" IS NOT NULL)
    ),
    -- A failed row says why.
    ADD CONSTRAINT "notifications_failed_error_chk" CHECK (
        "status" <> 'FAILED' OR "error_message" IS NOT NULL
    ),
    -- A secret never outlives the send: a final sensitive row has an empty payload.
    ADD CONSTRAINT "notifications_secret_erased_chk" CHECK (
        NOT "sensitive" OR "status" NOT IN ('SENT', 'DELIVERED', 'FAILED') OR "payload" = '{}'::jsonb
    );
