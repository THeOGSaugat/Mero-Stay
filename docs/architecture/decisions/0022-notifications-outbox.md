# 0022. Notifications: database outbox, Amazon SES and Sparrow SMS

- **Status:** Accepted
- **Date:** 2026-12-02
- **Phase:** 16. Builds on the Phase 2 `notifications` table, ADR 0007 (payments), ADR 0008
  (partners see customers by name only), ADR 0017 (live gateways), ADR 0018 (admin setup links)
  and ADR 0020 (refunds). Closes gap 37.

## Context

MeroStay sent no email or SMS. Customers learned about bookings, payments and refunds only by
opening the site; partners learned about new bookings only from their dashboard; a new admin's
one-time setup link had to be handed over in person (gap 37). The owner's Phase 16 brief asked
for email (Amazon SES) and SMS (Sparrow SMS) for these events, sent asynchronously so an API
response never waits for a provider. It also set limits:

- a database outbox, with no external queue (no Redis or RabbitMQ);
- a log adapter in development and CI, so no real message is ever sent there;
- no in-app notification centre and no push notifications.

Phase 2 had created a `notifications` table (channel, provider, recipient, template, payload,
status) that nothing wrote to.

**Owner decisions (2026-12-02):**

| Question | Decision |
|---|---|
| When "booking confirmed" (customer) and "new booking" (partner) go out | **When items are actually confirmed.** Pay-at-property items: when the trip is confirmed. Online items: when their payment succeeds. Nobody hears about a booking that may still expire unpaid |
| The setup link sits in the outbox until it is sent | **Email it and erase it afterwards.** The creating admin still sees it once, as a fallback |
| Failed sends | **Retry, then mark failed.** Up to 5 attempts, about 1 min, 5 min, 30 min and 2 h apart. Permanent errors fail at once |

## Decision

### 1. The outbox: the existing table, extended by a new migration

`20261202090000_notifications_outbox` extends the Phase 2 table instead of adding a second one.
No applied migration is edited.

- **Statuses.** `QUEUED` is renamed `PENDING`, and `PROCESSING` is added: PENDING → PROCESSING →
  SENT, or FAILED. `DELIVERED` stays for future delivery receipts (gap 44).
- **New columns:**
  - `attempts`, `next_attempt_at`, `locked_at` and `updated_at`;
  - `dedupe_key` (unique): one row per event and recipient;
  - `sensitive`: the payload holds a secret.
- **Changed column:** `provider` (the adapter that sent the row: `ses`, `sparrow` or `log`) is
  nullable until the row is sent.
- **Index:** `(status, next_attempt_at)`, for the worker's scan.
- **CHECKs, repeating the rules in the database:**
  - `attempts` is between 0 and 20;
  - template names are snake_case;
  - an email recipient looks like an address, and an SMS recipient is E.164;
  - `sent_at` is set exactly when the row is SENT or DELIVERED;
  - a FAILED row has an error;
  - **a final sensitive row has an empty payload**, so a setup link can never stay behind.
- **Rows that existed before the outbox** (only the old sample seed's placeholder) are closed as
  FAILED with a reason by the migration, so they are never sent.

### 2. Writing: in the transaction of the business change

`modules/notifications/outbox.ts` holds one function per event. Each takes the transaction client
of the change it reports, so the notification row exists exactly when the change committed: a
rollback removes both, and a crash after the commit loses neither. Recipients without an email
address or an E.164 phone number are skipped, and `createMany(skipDuplicates)` on `dedupe_key`
makes a repeated event a no-op.

| Event (where) | Rows |
|---|---|
| Trip confirmed (`trips.confirm`): its pay-at-property items | `booking_confirmation` to the customer (email; SMS when a phone is known) and `partner_booking_alert` to each provider (email) |
| Online payment succeeded (`payments.recordSuccess`, which every path uses: callback, simulated confirm, re-checks, the dev simulator) | `payment_receipt` email, plus the confirmation and partner alerts for the items it fully paid |
| Refund completed (`refunds.completeLocked`: Khalti by API, eSewa by hand, or found by a check) | `refund_processed` email |
| Admin created, or a new setup link issued (`admin-accounts.issueLink`) | `admin_setup_link` email, **sensitive** (gap 37) |

The customer's address is the trip's contact email or phone, falling back to the account's. An
SMS is queued only for a Nepali mobile number (`+977` 96/97/98…), the only numbers Sparrow
delivers to (gap 46). A partner's address is the provider's contact email, falling back to the owner's account. A
partner's payload names the guest only (ADR 0008), and a customer's payload never includes
commission.

### 3. Templates

`modules/notifications/templates.ts` maps each template name to a Zod payload schema and to an
email (subject, simple HTML with inline CSS, plain text) and, for `booking_confirmation`, an SMS.

- **Templates:** `booking_confirmation`, `partner_booking_alert`, `payment_receipt`,
  `refund_processed` and `admin_setup_link`. `payment_receipt` was added because "payment received"
  is one of the brief's events.
- **Snapshots.** Payloads are snapshotted when the event happens, so a later edit to a listing
  does not change a queued message. They are validated again before sending: a payload that does
  not fit fails the row permanently instead of sending a broken message.
- **HTML escaping.** Every value is HTML-escaped; listing titles come from partners.
- **SMS length.** An SMS is at most 160 characters. The link is dropped if it would go over, and
  rendering throws beyond that.
- **Formatting.** Money is shown as the web shows it (`Rs. 12,34,567.00`), using string operations
  only (`domain/money-format.ts`). Service dates are calendar dates, and instants are shown in
  Nepal time.

### 4. The worker: `FOR UPDATE SKIP LOCKED`, sent only after success

`jobs/notifications.ts`, run by `npm run jobs:notifications` (once) or `jobs:notifications:watch`
(every `NOTIFICATIONS_INTERVAL_SECONDS`, default 15; `npm run dev` starts it).

1. **Take back stale claims.** Rows left PROCESSING for more than 15 minutes (their worker died)
   go back to PENDING, or to FAILED when no attempt is left.
2. **Claim.** One statement selects up to 50 due PENDING rows `FOR UPDATE SKIP LOCKED` and marks
   them PROCESSING with `attempts + 1`. Concurrent workers get disjoint rows, and a claimed row is
   no longer PENDING, so a second run never sends it again.
3. **Send** through the provider.
4. **Record.** SENT (with time, provider and message id) only after the provider accepted the
   message. Otherwise the row goes back to PENDING with a later `next_attempt_at` (transient
   error, attempts left), or to FAILED with the error. A sensitive payload is erased once the row
   is final. Every update is conditional on the row still being PROCESSING.

Delivery is **at least once**. A worker that dies after the provider accepted a message but
before step 4 leaves a row that is sent again once its claim is taken back. Losing a booking
confirmation or a setup link is worse than a rare duplicate.

### 5. Adapters

`lib/notifications/` defines `NotificationProvider` with `sendEmail(to, subject, { html, text })`
and `sendSms(to, body)`. A `NotificationSendError` says whether a failure is permanent. Stored
error messages hold a name and an HTTP status only, never a key, token or body.

| Adapter | When | Notes |
|---|---|---|
| **Log** | Always outside production; in production only with `NOTIFICATIONS_MODE=log` | Nothing is sent. Development logs the message (subject and text), so a setup link can be opened from the terminal. In production the log is **redacted**: channel, subject and a masked recipient, never a body |
| **Amazon SES** (`@aws-sdk/client-sesv2`, the same SDK family as the S3 storage driver) | Production (`NOTIFICATIONS_MODE` unset or `live`) | `AWS_REGION` and `SES_FROM_EMAIL`. `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY` as a pair, or the SDK's default chain (an IAM role). Throttling, quotas, outages and network errors are retried; rejected messages and bad requests are not |
| **Sparrow SMS** (HTTP API v2, `fetch`, no SDK) | Production | `SPARROW_SMS_TOKEN` and `SPARROW_SMS_FROM`. Nepali mobile numbers only (`+97798…` → `98…`; the outbox queues no other numbers, and the adapter fails them permanently if one arrives). HTTP 429, 5xx and network errors are retried; other refusals are not |

Production refuses to start without the SES and Sparrow settings and `PUBLIC_WEB_URL` (used in
links), unless `NOTIFICATIONS_MODE=log` is set. `SPARROW_SMS_API_URL`, a test override, is
refused in production. Tests use capturing providers and fakes; nothing in CI reaches AWS or
Sparrow.

## Consequences

- An API response never waits for SES or Sparrow, and a provider outage delays messages without
  failing bookings, payments or refunds.
- A message exists if and only if its business change committed. Duplicates are possible after a
  worker crash, never losses.
- The setup link is emailed (gap 37 closed) and stored in clear only until it is sent. The
  database refuses a final row that still holds it.
- The worker must run in production alongside the hold-release job (launch checklist).
- **Not built (out of scope):** an in-app notification centre, push notifications,
  per-user preferences or unsubscribe, delivery receipts and bounce handling, and an admin view of
  failed rows. New gaps 44–47 record what matters before launch.

## Alternatives considered

- **Send inside the request:** it slows every confirm and payment, and a provider outage would
  fail the business action or lose the message. Rejected.
- **External queue (Redis, SQS, RabbitMQ):** a second store to run, with no transactional link to
  the business change (a "dual write"). Ruled out by the brief.
- **`LISTEN/NOTIFY` instead of polling:** lower latency, but it needs a long-lived connection
  through Neon's pooler, and a 15 s poll is enough for these messages.
- **A second table:** the Phase 2 table already had the right shape and was empty.
