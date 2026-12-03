# Phase 16: Notifications (email + SMS)

- **Status:** Awaiting review
- **Branch:** `phase/16-notifications`
- **Date completed:** 2026-12-02

## Scope (as approved)

Owner's Phase 16 brief (2026-12-02):

- A **database outbox** (`notifications`): rows written in the same transaction as the business
  change; PENDING → PROCESSING → SENT / FAILED, attempts, error, `created_at`, `sent_at`.
- A **worker** (`npm run jobs:notifications`), idempotent and safe to run concurrently
  (`FOR UPDATE SKIP LOCKED`).
- A `NotificationProvider` interface (`sendEmail`, `sendSms`) with **Amazon SES**
  (`@aws-sdk/client-sesv2`), **Sparrow SMS** (HTTP) and a **log adapter** that is always used
  outside production or with `NOTIFICATIONS_MODE=log`.
- Events:
  - booking confirmed, to the customer (email + SMS);
  - new booking, to the partner (email);
  - refund processed (email);
  - admin setup link (email; closes gap 37);
  - payment received (email receipt).
- Templates `booking_confirmation`, `partner_booking_alert`, `refund_processed` and
  `admin_setup_link` (inline-CSS HTML). SMS at most 160 characters.
- Tests, docs (ADR 0022, `api.md`, `.env.example`, README, gaps), 3–5 commits.

**Not built (the brief's exclusions):**

- an in-app notification centre or bell;
- push notifications;
- OAuth or 2FA;
- new gateways;
- automated payouts.

Email verification and password reset (roadmap items that would also send email) were not built
either. Phase 17 has not been started.

**First, a docs bookkeeping commit on `main`:** `db9256e`, CI green (run 46926992187). It marks
Phase 15 and `v0.15.2` merged and tagged, and Phase 16 in progress.

**Owner decisions (asked at the start, 2026-12-02):**

| Question | Answer |
|---|---|
| When "booking confirmed" and "new booking" go out | **When items are actually confirmed.** Pay-at-property items: at trip confirm. Online items: when their payment succeeds |
| The setup link while it waits in the outbox | **Email it, then erase it.** The creating admin still sees the link once |
| Failed sends | **Retry, then mark failed:** 5 attempts (about 1 min, 5 min, 30 min, 2 h). Permanent errors fail at once |

**Defaults I stated:**

- **`payment_receipt` template.** Added because "payment received" is one of the brief's events.
- **The existing table.** The Phase 2 `notifications` table (empty, unused) is extended rather than
  replaced.
- **SMS only to Nepali mobiles.** Sparrow delivers only to these (gap 46).
- **Partner payloads.** They name the guest only (ADR 0008).

## What was built

ADR: [0022](../architecture/decisions/0022-notifications-outbox.md).

### Outbox (migration `20261202090000_notifications_outbox`)

- **Statuses.** `QUEUED` is renamed `PENDING`; `PROCESSING` is added.
- **New columns:** `attempts`, `next_attempt_at`, `locked_at`, `updated_at`, a unique `dedupe_key`
  (one row per event and recipient) and `sensitive`. `provider` is nullable until the row is sent.
- **Index:** `(status, next_attempt_at)`.
- **CHECKs:**
  - `attempts` is between 0 and 20;
  - template names are snake_case;
  - email and E.164 recipients;
  - `sent_at` is set exactly when the row is SENT or DELIVERED;
  - a FAILED row has an error;
  - **a final sensitive row has an empty payload.**
- **Legacy rows.** Rows written before the outbox (only the old sample seed's placeholder) are
  closed as FAILED with a reason, so they are never sent. No applied migration was edited.
- **Writers** (`modules/notifications/outbox.ts`) take the transaction client of the change:
  - `trips.confirm` (pay-at-property items) and `payments.recordSuccess` (every success path):
    `booking_confirmation` (email, plus SMS for a Nepali mobile) and `partner_booking_alert` per
    provider; `payment_receipt` on payment;
  - `refunds.completeLocked`: `refund_processed`;
  - `admin-accounts.issueLink`: `admin_setup_link`, sensitive.
- **Repeated events** are no-ops (`skipDuplicates` on `dedupe_key`). A rollback removes the row with
  the change.

### Templates (`modules/notifications/templates.ts`)

- **Validation.** A Zod schema per template. The snapshotted payload is validated again before
  sending; a mismatch fails the row permanently.
- **Content.**
  - Every value is HTML-escaped. The HTML uses inline CSS, and a plain-text part goes with it.
  - Money is formatted as the web formats it, with string operations only
    (`domain/money-format.ts`).
  - Dates are calendar dates; instants are shown in Nepal time.
- **SMS.** The link is dropped if keeping it would go over 160 characters; rendering refuses
  anything longer.

### Worker (`jobs/notifications.ts`, `scripts/notifications.ts`)

1. **Take back stale claims.** Rows left PROCESSING for more than 15 minutes return to PENDING, or
   become FAILED when no attempt is left.
2. **Claim.** Up to 50 due rows with `FOR UPDATE SKIP LOCKED`, in one statement that marks them
   PROCESSING with `attempts + 1`.
3. **Send** through the provider.
4. **Record.**
   - SENT only after the provider accepted, with the provider and message id.
   - A transient error goes back to PENDING with a backoff; a permanent error, or no attempts
     left, becomes FAILED.
   - A sensitive payload is erased once the row is final.
   - Every update requires the row to still be PROCESSING.

Delivery is at least once (ADR 0022).

**Commands:**

- `npm run jobs:notifications` runs once;
- `:watch` runs every `NOTIFICATIONS_INTERVAL_SECONDS` (default 15);
- `npm run dev` now starts the worker as a fourth process.

### Adapters (`lib/notifications/`)

- **Log.**
  - Always used outside production.
  - In development it prints subject and text, so a setup link can be opened from the terminal.
  - In production (`NOTIFICATIONS_MODE=log`) it is redacted: channel, subject and a masked
    recipient only.
- **SES** (`@aws-sdk/client-sesv2`).
  - Needs `AWS_REGION` and `SES_FROM_EMAIL`, plus a key pair or the SDK's default chain.
  - Throttling, 5xx and network errors are retried; rejections are permanent.
- **Sparrow** (`fetch`, form POST to the v2 API).
  - Needs `SPARROW_SMS_TOKEN` and `SPARROW_SMS_FROM`; sends to 10-digit Nepali mobile numbers.
  - 429, 5xx and network errors are retried.
- **Stored errors** never hold a key, token or body (tested).
- **Production** refuses to start without the SES and Sparrow settings and `PUBLIC_WEB_URL`, unless
  `NOTIFICATIONS_MODE=log`. `SPARROW_SMS_API_URL` (a test override) is refused in production.

### Web

The admin "Add admin" result now says the link was emailed, and still shows it once.

## Gap 37: evidence that it is closed

- **The setup link is queued.** `admin-accounts.issueLink` writes an `admin_setup_link` row in the
  same transaction as the token. The row is `sensitive`, with dedupe key
  `admin_setup_link:<tokenId>`.
- **Integration tests** (`outbox.integration.test.ts`, `worker.integration.test.ts`):
  - creating an admin queues exactly one row, and the API still returns the link;
  - the worker's email carries the full `https://…/admin-setup#token=…` link;
  - after sending, the row is SENT and its payload is `{}`;
  - the database refuses a final sensitive row that still holds a payload
    (`notifications_secret_erased_chk`).
- **Docs.** Gap 37 is moved to "Closed" in `operational-gaps.md`; README and `api.md` are updated.

## Important technical decisions

- **Outbox in PostgreSQL, polled.** This is what the brief required. `LISTEN/NOTIFY` would need a
  long-lived connection through Neon's pooler.
- **Extending the Phase 2 table** with a new migration instead of adding a second table.
- **At-least-once delivery.** A rare duplicate is better than a lost confirmation or setup link.
- **Payloads are snapshots,** validated again when sent.
- **SMS only for Nepali mobiles,** checked both when queuing and in the adapter.

## Files created / changed

- **Migration and schema:**
  - `apps/api/prisma/migrations/20261202090000_notifications_outbox/migration.sql` (new);
  - `apps/api/prisma/schema.prisma`.
- **Domain:**
  - `apps/api/src/domain/money-format.ts` and `notification-retry.ts`;
  - `notifications.test.ts`.
- **Outbox and templates:** `apps/api/src/modules/notifications/`: `outbox.ts`, `templates.ts`, tests.
- **Hooks:**
  - `trips.service.ts`;
  - `payments.service.ts`;
  - `refunds.service.ts` (and an assertion in `refund-execution.integration.test.ts`);
  - `admin-accounts.service.ts`.
- **Seeds:**
  - `db/seed.ts`: the sample seed queues real rows instead of a placeholder;
  - `db/demo/reset-demo.ts`: deletes the demo's notifications.
- **Adapters:** `apps/api/src/lib/notifications/`: `types`, `log`, `ses`, `sparrow`, `index` and
  tests.
- **Settings:**
  - `apps/api/src/config/env.ts`;
  - `env-notifications.test.ts`;
  - the production fixtures (`testing/production-env.ts` and the four tests that use it).
- **Worker:**
  - `apps/api/src/jobs/notifications.ts` (+ unit test);
  - `scripts/notifications.ts`;
  - `worker.integration.test.ts`.
- **Packages:**
  - `apps/api/package.json`, root `package.json`: scripts, `dev`, `@aws-sdk/client-sesv2`;
  - `package-lock.json`.
- **Web:** `apps/web/src/components/admin/admin-accounts-view.tsx`: copy only.
- **Docs:**
  - ADR 0022;
  - `api.md`, `data-model.md`, `local-setup.md`, `operational-gaps.md`, `roadmap.md`;
  - README, CLAUDE.md, `apps/api/.env.example`;
  - this report.

## Verification (real command output)

| Check | Result |
|---|---|
| `format:check`, `lint`, `typecheck` (API, web, e2e) | Pass |
| API unit | **441/441**, 43 files (new: templates, money formatting, retry schedule, adapters, settings, worker with a fake database) |
| Web unit | **127/127** (copy change only) |
| API integration (disposable PostgreSQL in Docker) | **355/355**, 26 files (new: `outbox` and `worker` integration files; a `refund_processed` assertion in refund execution) |
| E2E (booking mode, disposable database, `CI=1`, no retries) | **52/52** |
| `npm audit` | 0 vulnerabilities (after `a26c365`) |
| Drift check (`prisma migrate diff … --exit-code`) | Exit 0: schema and migrations agree |
| Commit `32b4691` on its own (separate worktree, no adapters or worker) | typecheck, lint, API unit **425/425**, integration **349/349** (25 files) |
| Commit `dde96b9` on its own (separate worktree) | typecheck, lint (API and web), Prettier, API unit **441/441**, integration **355/355**, web unit **127/127** |
| Worker CLI on a copy of the demo data (log adapter) | 2 messages sent: SENT, attempts 1, provider `log` |
| Migration on legacy data (a copy with a pre-outbox `PENDING` row) | The old row is closed as FAILED with its reason and never sent |
| CI on `44aa919` (run 46930963689) | **Green:** verify job and E2E journeys |
| **Neon integration run** (test branch, committed code `44aa919`) | **350 passed, 5 skipped**, 26 files, on the second attempt. See below |

**Neon end-of-phase run, every attempt:**

| Attempt | Started (UTC) | Code | Result |
|---|---|---|---|
| 1 | 2026-12-02 17:02:56 (ended 18:45:37) | `44aa919`, no uncommitted code | **Not clean:** 348 passed, 2 failed, 5 skipped (6161 s). (a) `partner-admin`: "an activity: its start time as details" got no data back from a listing create after 13 s; (b) `trips`: "a multi-night stay that is full on ONE night…" hit the 30 s test timeout. Neither test touches notification code, both pass locally and in CI, and the Mac did not sleep. The run did not record the failed call's status, so a Neon slowdown is the likely cause but is **not proven** |
| 2 | 2026-12-02 18:46:16 (ended 20:15:56) | `44aa919`, no uncommitted code before or after | **Passed: 350 passed, 5 skipped, 25 files + 1 skipped**, exit 0, 5380 s (about 90 minutes) |

- **The 5 skipped tests** are the demo-seed file, which runs only against a local database
  (`describe.skipIf(!local)`), by design.
- **Guard, checked before the runs:**
  - the test endpoint (`ep-silent-rain…`, pooled and direct the same) differs from dev
    (`ep-muddy-sunset…`);
  - no database URL was set in the shell.
- **Conditions:** `caffeinate -i npm run test:integration`, lid open, plugged in for most of
  attempt 2. No sleep events in either run (`pmset` log); no retries, no changed timeouts, no
  skipped tests beyond the local-only file.

**Existing tests changed** (expected data only, never what is tested):

- the production-settings fixtures add placeholder notification settings, because production now
  requires them;
- the settings defaults test expects `NOTIFICATIONS_INTERVAL_SECONDS: 15`.

**What testing found** (all fixed before committing):

- running the worker on the demo copy failed a legacy `trip_confirmed` placeholder row. The
  migration now closes such rows, and the sample seed queues real rows instead;
- room messages could repeat the parent listing's name when the room title already contained it.
  The title logic is fixed;
- `npm audit` reported a critical advisory in `cross-spawn` that was already on `main`. Fixed in its
  own lockfile-only commit.

## Commits

| Hash | Message | Content |
|---|---|---|
| `db9256e` (on `main`) | `docs: mark Phase 15 and v0.15.2 tagged, start Phase 16` | Bookkeeping before the phase (CI green) |
| `a26c365` | `chore(deps): bump cross-spawn to 7.1.2 (GHSA-ghv9-86vm-4v8m)` | Lockfile only. `npm audit` found a critical advisory already present on `main`; fixed on its own |
| `32b4691` | `feat(api): add notification outbox, templates and event hooks` | Migration, schema, templates, outbox writers, the four hooks, tests (16 files) |
| `dde96b9` | `feat(api): add SES and Sparrow adapters, notifications worker and settings` | Adapters, settings, worker and CLI, scripts and dependency, worker tests, `.env.example`, web copy (23 files) |
| `44aa919` | `docs: Phase 16 notifications (ADR 0022, gaps, report)` | ADR 0022, docs, gaps, CLAUDE.md, README, this report |
| (this commit) | `docs: record Phase 16 Neon verification` | The Neon attempts and the CI result in this report |

## Security and constraints checklist

- **No real message is sent in development, tests or CI.**
  - Outside production the log adapter is forced, whatever the settings.
  - Tests use capturing providers and a fake `fetch` and SES `send`.
  - CI has no AWS or Sparrow settings.
- **Secrets.**
  - The setup link is stored in clear only until its row is final; the database enforces the
    erasure.
  - Error text and the production log never carry keys, tokens or bodies.
  - `.env.example` holds placeholders only.
- **Privacy.**
  - Partners get the guest's name only.
  - Customers never get commission.
  - The SMS goes only to the trip's own contact number.
- **Integrity.** No raw SQL is concatenated: the worker's claim is a parameterised `Prisma.sql`.
- **Secret scan before every commit:**
  - the CLAUDE.md §2.3 checklist: keyword hits were field names, comments, placeholders, the test
    passphrase and a fake token;
  - a script comparing each commit and the pending diff with the real values in the `.env` files:
    the only match was `EPAYTEST`, eSewa's public UAT product code, already on `main`;
  - `.env` and `node_modules` are still ignored.

## Known limitations / follow-ups

- **Gap 44:** no delivery receipts or bounce/complaint handling (SES SNS, Sparrow reports).
- **Gap 45:** failed notifications are visible only in the database: no admin list, requeue or
  alert.
- **Gap 46:** SMS only to Nepali mobiles; English only; no preferences.
- **Gap 47:** the production SES (verified domain, out of the sandbox) and Sparrow (approved
  sender) accounts are not provisioned. They are on the launch checklist, together with running the
  worker.
- **Not built:** email verification, password reset, unsubscribe. All messages are transactional.

## How to review

1. Read ADR 0022 and the migration.
2. `npm run dev`, then book a pay-at-property stay as the demo customer and confirm the trip. The
   worker prints the customer email, the SMS and the partner email within 15 s.
3. As an admin, open Admins → Add admin. The terminal prints the setup email with the link.
   Afterwards the row's payload is `{}`
   (`SELECT status, payload FROM notifications WHERE template='admin_setup_link'`).
4. On a disposable database:

   ```
   TEST_DATABASE_URL=… npx vitest run --project integration src/modules/notifications
   ```
