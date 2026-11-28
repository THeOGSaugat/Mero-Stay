# Phase 15: Reviews, amenities & listing photos

- **Status:** Awaiting review
- **Branch:** `phase/15-reviews-amenities-photos`
- **Date completed:** 2026-11-28

## Scope (as approved)

Owner's Phase 15 brief:

- **Reviews** of completed bookings only: one per booking item, 1–5 stars, optional text and an
  optional photo (private until approved). Auto-published; an admin hides one with a reason
  (audited). The listing shows its rating and a paginated list. Partners read their reviews;
  admins hide them.
- **Amenities:** a data-driven checklist per listing type, used by search filters; no hard-coded
  names (guard test).
- **Partner listing photos** on the Phase 10 storage: validated, metadata stripped, public through
  a controlled path, a primary photo and a gallery order, admin removal audited.
- Backend, frontend, tests and docs.

**Not built:** notifications, OAuth, 2FA, email verification or reset, automated payouts, new
gateways, hardening items. Phase 16 has not been started.

**First, a docs bookkeeping commit on `main`** (`e89737c`, CI green, run 46121310772): Phase 14
marked merged and tagged `v0.14.0`; Phase 15 in progress.

**Owner decisions (asked at the start, 2026-11-28):**

| Question | Answer |
|---|---|
| When a booking can be reviewed (nothing marks items COMPLETED) | **Once the service is over** in Nepal time: the day after the last service date; not cancelled or voided |
| How a review photo becomes public | **An admin approves each photo**; until then only the author and admins see it |
| Amenity lists | **The proposed lists**, seeded by migration (ADR 0021); guide languages stay their own field |
| Image processing | **No new dependency:** type from the bytes, metadata stripped, no resizing or re-encoding (gap 42) |

**Defaults I stated:**

- **Phase number:** this is Phase 15; Search UX moves to 16.
- **Public reviewer names:** first name and last initial.
- **Ratings:** computed when read, not stored (reasons in ADR 0021).

## What was built

ADR: [0021](../architecture/decisions/0021-reviews-amenities-photos.md).

### Reviews

- `POST /trips/:id/items/:itemId/review` by the trip's own customer; another customer's trip is a
  404.
- **Eligibility:** confirmed, in progress or completed; not voided; the last service date before
  today in Nepal. One per item, 1–5 whole stars, title ≤ 120, text ≤ 2000.
- **Enforced by the database too:** the `reviews_guard` trigger re-checks eligibility against the
  real clock, keeps reviews immutable and makes HIDDEN final.
- **Auto-published.** `POST /admin/reviews/:id/hide {reason}` is audited and idempotent.
- **Rating** (`{ count, average }`) is computed from PUBLISHED reviews when read, on cards, the
  listing page and the reviews list. A hide shows at once.
- **Review photo:** one per review. Stored like listing photos and PENDING until an admin approves
  or rejects it (audited, final). Public only once APPROVED; the author and admins can open it
  earlier.
- **Partner view:** `GET /partner/reviews`, own listings only, read-only.
- **Public names:** first name and last initial; admins see the full name.

### Amenities

- `amenities`, `listing_type_amenities` and `listing_amenities`, seeded with the owner's lists.
- A listing ticks only its type's active amenities (service, plus the
  `listing_amenities_allowed_chk` trigger). A room shows and matches its hotel's as well.
- `GET /amenities?listingType=`; `GET /listings?amenities=a,b` requires every one;
  `422 UNKNOWN_AMENITY`.
- **Guard test:** no seeded amenity code as a string literal in API or web application code.

### Listing photos

- **Upload:** `POST /partner/listings/:id/photos` with the image itself (JPEG, PNG or WebP;
  ≤ 5 MB; ≤ 20 per listing). The type comes from the bytes and must match the header.
- **Metadata stripped:** JPEG/PNG as in Phase 10; WebP EXIF and XMP chunks dropped, their flags
  cleared.
- **Storage:** `DocumentStorage` (local in development, tests and CI; S3-compatible in
  production). The server-generated key never leaves the API.
- **Access:** public **only while the listing is public**, and only through
  `GET /api/v1/listing-photos/:id` (`public, max-age=300`, `nosniff`, sandbox CSP); the owning
  partner and admins otherwise.
- **Order:** position 0 is primary; full reorder or make primary. A room without photos uses its
  hotel's.
- **Removal:** the partner deletes, an admin removes with a reason (audited). The row stays as a
  tombstone and the object is deleted.

### Web

- **Cards and the listing page:** real photos (the illustration, labelled, when there are none),
  the rating, amenities, a gallery, and a paginated Reviews section.
- **Search:** amenity filters from the API.
- **Trip page:** "Write a review", then an optional photo.
- **Partner:** a photos panel (upload, order, delete), an amenities checklist, and a Reviews page.
- **Admin:** a Reviews page (photo approvals, hiding) and photo removal on Listings.

## Important technical decisions

- **One migration** (`20261128090000_reviews_amenities_photos`). The Phase 2 `reviews` table gains
  only the hide fields; applied migrations are untouched. The diff of the migrations against
  `schema.prisma` is empty.
- **Eligibility uses the database clock**, so tests write finished bookings directly
  (`testing/past-booking.ts`) instead of moving the app's clock.
- **Same bucket as documents:** objects stay private in storage; the API decides who sees what.
  No new configuration.
- **ADR 0013 and the new amenity guard both pass:** no listing-type or amenity code in
  application code.

## Files created / changed

**API**

- **Migration and schema:** `prisma/migrations/20261128090000_reviews_amenities_photos/`,
  `schema.prisma`.
- **Domain:** `domain/reviews.ts`, `amenities.ts`, `photos.ts`.
- **Library:** `lib/image-content.ts`, storage keys in `lib/storage/`.
- **Modules:**
  - `modules/amenities/`, `modules/photos/`, and `modules/reviews/` (service, serializers, public
    and customer routes);
  - listings search and detail (photos, rating, amenities, filter);
  - partner and admin routes, `lib/database-errors.ts`, `app.ts`.
- **Tests:**
  - `domain/phase15.test.ts`, `domain/amenity-guard.test.ts`, `lib/image-content.test.ts`;
  - `modules/reviews/phase15.integration.test.ts`;
  - `testing/past-booking.ts`, `testing/sample-images.ts`;
  - E2E world (Phase 15 accounts and stay).

**Web**

- **Display logic:** `lib/listing-media.ts`, `lib/reviews-display.ts`, `lib/search.ts` (amenity
  filters), types.
- **Components:**
  - listing card, listing detail and `listing-reviews.tsx`, search filters;
  - `trip/review-item.tsx`;
  - `partner/listing-media-panels.tsx`, `partner/reviews-view.tsx`;
  - `admin/reviews-admin-view.tsx`.
- **Pages:** `/partner/reviews`, `/admin/reviews`; navigation.
- **Tests:** `lib/phase15-logic.test.ts`; `e2e/reviews-photos.spec.ts`.

**Docs:** ADR 0021, `api.md`, `data-model.md`, `frontend.md`, `operational-gaps.md`, `roadmap.md`,
`CLAUDE.md`, `README.md`, `.env.example` (note only), this report.

## Verification (real command output)

| Check | Result |
|---|---|
| `format:check`, `lint`, `typecheck` (API, web, e2e) | Pass |
| API unit | **392/392** (373 + 19 new: eligibility, rating math, names, amenities, photo order, image checks with a WebP that carries EXIF/XMP, the amenity guard) |
| Web unit | **127/127** (118 + 9 new) |
| API integration (disposable PostgreSQL 17) | **333/333**, 22 files (317 regression + 16 new) |
| E2E (booking mode, disposable database) | **52/52** (46 + 6 new: 3 journeys × desktop and mobile); also **52/52** with 8 workers |
| `npm audit` | 0 vulnerabilities |
| Commit 1 on its own (separate worktree: `npm ci`, format, lint, typecheck, unit, integration and E2E on disposable databases) | All pass: API unit 392/392, web unit 118/118, integration 333/333, E2E 46/46 (the new journeys come with commit 2) |
| CI, first run on `cc8bac3` (run 46166421543) | **Failed:** `verify` passed; E2E 46 passed, 2 failed, 4 not run. A race in the new test (below), fixed in the following commit |
| E2E after the fix (local, `CI=1`, no retries) | **52/52** with 1, 2 and 8 workers |
| CI after the fix | Checked on the pushed head (see the final report) |
| **Neon integration run** (test branch, committed code `5841344`) | **333/333**, 22 files, on the second attempt (the first was cut by the Mac sleeping). See below |

**Neon end-of-phase run, every attempt:**

| Attempt | Started (UTC) | Code | Result |
|---|---|---|---|
| 1 | 2026-11-28 07:59:30 (ended 09:17:41) | `5841344`, no uncommitted code | **Not clean, environmental:** 243 passed, 8 failed, 82 skipped (9 of 22 files). The Mac went into clamshell sleep (lid closed) at 14:17:39 for 45 s and at 14:56:09–15:02:12 Nepal time (`pmset` log; `caffeinate -i` does not prevent lid-closed sleep). The documents test stalled 497 s, then Neon answered `DatabaseNotReachable` / "Can't reach database server" (P2010) and the remaining files failed in setup. The guard was re-checked first (test endpoint ≠ dev) |
| 2 | 2026-11-28 15:21:39 (ended 16:40:02) | `5841344`, no uncommitted code before or after | **Passed: 333/333 tests, 22/22 files**, exit 0, 4702.31 s (about 78 minutes) |

- **Attempt 1 was environmental, not a code failure:** it broke while the Mac slept with the lid
  closed. No code changed between the attempts.
- **Endpoints:** attempt 1 used `ep-rapid-glade…`. Before attempt 2 the owner pointed
  `apps/api/.env.test` at a new test branch, `ep-misty-frost…`. Both differ from dev
  (`ep-muddy-sunset…`).
- **Guard, re-checked before each attempt:** pooled and direct URLs name the same endpoint, it
  differs from dev, and no database URL was set in the shell.
- **Conditions for attempt 2:** `caffeinate -i npm run test:integration`, lid open, on battery;
  no sleep events during the run (`pmset` log); no retries inside the run, no changed timeouts, no
  skipped tests.

**Existing tests changed** (expected data only, never what is tested):

- `schema.integration.test.ts`: the table inventory gains the five new tables.
- `constraints.integration.test.ts`: the rating CHECK test now uses a stay that is over, since the
  eligibility trigger runs first.
- `seed.integration.test.ts`: checks the seed's own review, since other test files now write
  reviews too.

**What testing found** (all fixed before committing):

- my test read a partner-only photo URL as if it were the public one;
- my check for the storage key matched the partner URL's text;
- an E2E fixture name ("Asha Gurung desktop") showed, correctly, as "Asha D.";
- on mobile, a reviews check could see React's streaming placeholder; the check is now scoped to
  the rendered Reviews section;
- **CI caught the same race in the rating checks** after the push: Playwright found two
  `listing-rating` elements, one of them outside the rendered listing. A local probe showed the
  rating first inside React's hidden streaming container and then, alone, in the visible page, so
  no duplicate stays on the page. The two rating checks are now scoped to the rendered listing, with
  the same assertions. I had fixed only the reviews section earlier. No application code changed,
  so the Neon result (API tests) still applies.

## Commits

| Hash | Message | Content |
|---|---|---|
| `e89737c` (on `main`) | `docs: mark Phase 14 tagged and start Phase 15` | Bookkeeping before the phase (CI green) |
| `84eca2b` | `feat(api): verified reviews, amenity checklists and listing photos` | Migration, schema, domain rules, image checks, services and routes, unit and integration tests, fixtures (30 files) |
| `5841344` | `feat(web): reviews, amenity filters and real listing photos` | Cards, listing page, search filters, review form, partner and admin screens, web unit tests, E2E journeys and their world (24 files) |
| `cc8bac3` | `docs: record Phase 15 reviews, amenities, photos, ADR 0021 and Neon verification` | ADR 0021, API/data-model/frontend docs, gaps, roadmap, CLAUDE.md, README, `.env.example`, this report |
| (this commit) | `test(e2e): scope listing rating checks to the rendered listing` | The CI race fix and this report update |

## Security and constraints checklist

- **Auth and scoping:**
  - reviews only by the trip's customer (another's trip is a 404);
  - partners see only their listings' photos and reviews (another provider's is a 404);
  - `/admin…` needs ADMIN; wrong role is a 403 before any data.
- **Audit:** amenity changes, photo uploads, reorders, deletions and removals, review creation,
  hides and photo decisions. Metadata only, never file contents or storage keys.
- **Files:**
  - type from the bytes and matching the header; size limits;
  - metadata stripped (tests check a GPS-like marker is gone from the stored bytes);
  - server-generated keys never returned; served `nosniff` with a sandbox CSP;
  - public photos only while the listing is public, review photos only once approved.
- **Storage:** the existing abstraction (local in tests and CI: no cloud secrets).
- **Money** is unchanged (still digit strings at the boundary; the money-boundary check passes on
  every new response).
- **Secret scan** before every commit: the staged diff with a script comparing it against the real values in the `.env` files, plus the CLAUDE.md §2.3 checklist: no real values and no credential patterns; keyword hits were field names, the existing test passphrase, a fake GPS marker the metadata tests strip, and per-run random E2E passwords; `.env` and `node_modules` still ignored

## Known limitations / follow-ups

- **Gap 42:** no resizing, re-encoding or CDN (large photos cost mobile data).
- **Gap 43:** no restore of a hidden review, no reports or partner replies, no review edits, no
  replacing a rejected photo; eligibility is decided by dates because items are never marked
  COMPLETED.
- **Gap 38 (widened):** photo and amenity changes on approved listings are not re-reviewed.
- **Rating at scale:** the rating is one grouped query per page. A trigger-kept table can replace
  it if needed (ADR 0021).

## How to review

1. Read ADR 0021 and the migration's triggers.
2. On a disposable database: `TEST_DATABASE_URL=… npx vitest run --project integration
   src/modules/reviews` (16 journeys).
3. `E2E_DATABASE_URL=<disposable> npm run test:e2e:booking`, or by hand:
   - partner: upload a photo and tick amenities;
   - search with an amenity filter;
   - review a finished stay;
   - admin: Reviews → hide it, approve a photo.
