# 0021. Reviews, amenities and listing photos

- **Status:** Accepted
- **Date:** 2026-11-28
- **Phase:** 15. Builds on the Phase 2 review shape, ADR 0004 (data-driven verticals), ADR 0013
  (no type codes in application code), ADR 0016 (private storage) and ADR 0019 (illustrative
  images).

## Context

The web app showed placeholders: illustrative photos only (ADR 0019), no ratings and no
amenities. The database had a `reviews` table from Phase 2 that nothing wrote. Listing photos sat
in the unscheduled "Frontend polish" row. The owner's Phase 15 brief asked for:

- reviews of completed bookings, auto-published, which an admin can hide;
- a fixed amenity checklist per listing type, with search filters and no hard-coded names;
- partner listing photos on the Phase 10 storage;
- review photos that stay private until approved.

**Owner decisions (2026-11-28):**

| Question | Decision |
|---|---|
| When a booking can be reviewed | **Once the service is over** in Nepal time (the day after its last service date); not cancelled or voided. Nothing marks items COMPLETED automatically, so dates decide |
| Review photos | **An admin approves each photo**; until then only the author and admins see it |
| Amenity lists | The proposed lists, seeded by migration (below) |
| Image processing | **No new dependency:** type from the bytes, metadata stripped, no resizing or re-encoding (gap 42) |
| Phase number | This is Phase 15; Search UX moves to 16 |

## Decision

### 1. Reviews

- **Eligibility** (`domain/reviews.ts`, re-checked by the `reviews_guard` trigger):
  - the author is the trip's customer;
  - the listing and provider are the item's;
  - the item is CONFIRMED, IN_PROGRESS or COMPLETED and not voided;
  - its last service date is before today in Nepal (`CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kathmandu'`).

  Another customer's trip is a 404.
- **One per item** (the existing unique `booking_item_id`).
- **Content:**
  - 1–5 whole stars (the existing CHECK);
  - a title of at most 120 characters and text of at most 2000 (CHECKs);
  - **immutable once posted** (trigger): no edits.
- **Auto-published.** `POST /admin/reviews/:id/hide {reason}` makes a review HIDDEN, with who,
  when and why. It is audited and **final** (the trigger refuses publishing again); repeating it
  changes nothing.
- **Public view:** the reviewer is shown as first name and last initial ("Sita R."), never in full
  and never with contact details. Partners read their own listings' reviews
  (`GET /partner/reviews`) and cannot hide them. Admins see the full name.
- **Rating: computed when read, not stored.** `count` and `sum` of PUBLISHED reviews come from one
  grouped query per page (`listing_id, status` index), and `ratingSummary` gives the average to one
  decimal, half up, with integer arithmetic. Why computed:
  - a hide takes effect at once, with no trigger keeping a stored total in step;
  - a stored total can drift (a missed path, a bulk fix), and a computed one cannot;
  - the cost is one grouped query per search page or listing, fine at MVP scale.

  If that ever becomes slow, a trigger-maintained `listing_ratings` table can replace it without
  changing the API.
- **Review photo:** at most one per review (unique), with no replacement. Its status is PENDING →
  APPROVED or REJECTED (an admin, with a note when rejecting), and the decision is final (trigger).
  Public only when APPROVED, the review PUBLISHED and the listing public; the author and admins
  can open it in any state through the same URL.

### 2. Amenities

- **Data, not code.** `amenities` (code, name, order, active), `listing_type_amenities` (which
  types offer which) and `listing_amenities` (a listing's ticks), all seeded by migration:

  | Types | Amenities |
  |---|---|
  | Stays (hotel and room) | Wi-Fi, breakfast, parking, swimming pool, air conditioning, hot water, restaurant, mountain view |
  | Bus | Air conditioning, Wi-Fi, phone charging, reclining seats, toilet, drinking water |
  | Guide | Licensed guide, first-aid trained, hotel pickup, own transport, trekking gear provided |
  | Tour | Meals, accommodation, transport, permits and guide included |
  | Activity | Equipment included, hotel pickup, insurance included, photos or video, beginner-friendly |

  Guide languages stay the existing structured field, and there are no free-text amenities.
  Flights have none (the type is not offered).
- **Enforcement:** a listing ticks only active amenities of its own type, in the service
  (`422 AMENITY_NOT_ALLOWED`) and in a trigger (`listing_amenities_allowed_chk`).
- **A room shows and matches its own amenities plus its hotel's** (`effectiveAmenities`).
- **Search:** `GET /listings?amenities=a,b` (up to 10) returns listings that offer every one,
  themselves or through their parent. Unknown codes give `422 UNKNOWN_AMENITY`.
- **Web:** the filter checkboxes come from `GET /amenities?listingType=…`.
- **Guard test** (`domain/amenity-guard.test.ts`, like ADR 0013's): it reads the seeded codes from
  the migrations and fails if one appears as a string literal in API or web application code. A
  new amenity is a migration, never a code change.

### 3. Listing photos

- **Upload:** `POST /partner/listings/:id/photos` with the image itself (JPEG, PNG or WebP; at most
  5 MB; at most 20 per listing).
  - The type is read from the bytes (`lib/image-content.ts`) and must match the header.
  - Metadata is removed: JPEG/PNG as in ADR 0016; WebP by dropping its EXIF and XMP chunks and
    clearing their VP8X flags.
  - The storage key is server-generated (`listing-photos/<listing>/<photo>/<random>`) and never
    leaves the API.
  - The object is written first; if recording it fails, it is deleted.
- **Storage:** the same `DocumentStorage` abstraction and the same private bucket as verification
  documents (local disk in development, tests and CI, so no cloud secrets; S3-compatible in
  production, `STORAGE_DRIVER`). No new configuration.
- **Access rule:** a photo is **public only while its listing is public** (approved, verified
  provider, active type), and only through `GET /api/v1/listing-photos/:id`.
  - That route has no session, `Cache-Control: public, max-age=300`, `nosniff` and a sandboxing
    CSP. It never redirects to storage.
  - Otherwise only the owning partner (`/partner/listing-photos/:id/file`) and admins see it.
  - A short cache means a removed photo stops being served within minutes.
- **Order:** position 0 is the primary photo (cards and the listing header). `PUT …/photos/order`
  must name every active photo exactly once; `POST …/:photoId/primary` moves one to the front. A
  partial unique index keeps one photo per position.
  - A room without photos uses its hotel's.
  - Without any photo, the per-type illustrative image remains, labelled (ADR 0019).
- **Removal:** the partner deletes; an admin removes with a reason
  (`POST /admin/listing-photos/:id/remove`).
  - Both are audited; the row stays as a REMOVED tombstone and its object is deleted.
  - The trigger keeps files immutable and removal final, and refuses deletes.
- Uploads, reorders and deletions are audited (metadata only, never the file).

### 4. What is not built

- No restore of a hidden review, no reports by customers, no partner replies (the Phase 2 column
  stays unused), no review edits and no replacing a rejected photo (gap 43).
- No resizing, re-encoding or CDN (gap 42).
- Photos and amenities on approved listings are not re-reviewed (gap 38).
- Out of the brief: notifications, OAuth, 2FA, email verification and reset, automated payouts,
  new gateways, hardening items.

## Consequences

- Cards and listing pages show real photos, ratings and amenities when they exist, and keep the
  labelled illustration otherwise. The UI computes no rating: it formats the API's
  `{ count, average }`.
- **New tables:** `amenities`, `listing_type_amenities`, `listing_amenities`, `listing_photos`,
  `review_photos`.
- **New columns** on `reviews`: `hidden_at`, `hidden_by_id`, `hidden_reason`.
- Applied migrations are untouched (`20261128090000_reviews_amenities_photos`).
- Tests insert finished bookings directly (`testing/past-booking.ts`). The API refuses bookings in
  the past, and the database checks review eligibility against the real clock.
