-- Phase 15 (ADR 0021): amenities (a fixed, data-driven checklist per listing type), partner
-- listing photos and verified reviews with an optional photo, on the Phase 10 storage abstraction.
--
-- Guard triggers raise check_violation (23514) naming their constraint in the message, like the
-- earlier phases, so lib/database-errors.ts maps them centrally. Applied migrations are never edited.

-- ============================================================================
-- 1. Amenities: a checklist per listing type (owner's lists, 2026-11-28)
-- ============================================================================

CREATE TABLE "amenities" (
  "code" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "sort_order" INTEGER NOT NULL DEFAULT 0,
  "is_active" BOOLEAN NOT NULL DEFAULT true,
  CONSTRAINT "amenities_pkey" PRIMARY KEY ("code"),
  CONSTRAINT "amenities_code_chk" CHECK ("code" ~ '^[a-z][a-z0-9_]{1,40}$'),
  CONSTRAINT "amenities_name_chk" CHECK (length(btrim("name")) BETWEEN 1 AND 60)
);

-- Which amenities a listing of each type may offer (data, like provider_type_listing_types).
CREATE TABLE "listing_type_amenities" (
  "listing_type_code" TEXT NOT NULL,
  "amenity_code" TEXT NOT NULL,
  CONSTRAINT "listing_type_amenities_pkey" PRIMARY KEY ("listing_type_code", "amenity_code")
);
ALTER TABLE "listing_type_amenities"
  ADD CONSTRAINT "listing_type_amenities_listing_type_code_fkey" FOREIGN KEY ("listing_type_code") REFERENCES "listing_types"("code") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "listing_type_amenities_amenity_code_fkey" FOREIGN KEY ("amenity_code") REFERENCES "amenities"("code") ON DELETE CASCADE ON UPDATE CASCADE;

-- What a listing offers.
CREATE TABLE "listing_amenities" (
  "listing_id" UUID NOT NULL,
  "amenity_code" TEXT NOT NULL,
  CONSTRAINT "listing_amenities_pkey" PRIMARY KEY ("listing_id", "amenity_code")
);
CREATE INDEX "listing_amenities_amenity_code_idx" ON "listing_amenities"("amenity_code");
ALTER TABLE "listing_amenities"
  ADD CONSTRAINT "listing_amenities_listing_id_fkey" FOREIGN KEY ("listing_id") REFERENCES "listings"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "listing_amenities_amenity_code_fkey" FOREIGN KEY ("amenity_code") REFERENCES "amenities"("code") ON DELETE RESTRICT ON UPDATE CASCADE;

-- A listing selects only active amenities mapped to its own type.
CREATE FUNCTION "listing_amenities_allowed"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "listings" l
    JOIN "listing_type_amenities" m ON m."listing_type_code" = l."listing_type_code"
    JOIN "amenities" a ON a."code" = m."amenity_code"
    WHERE l."id" = NEW."listing_id" AND m."amenity_code" = NEW."amenity_code" AND a."is_active") THEN
    RAISE EXCEPTION 'violates check constraint "listing_amenities_allowed_chk": amenity not offered for this listing type'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'listing_amenities_allowed_chk';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER "listing_amenities_allowed_trg"
  BEFORE INSERT OR UPDATE ON "listing_amenities"
  FOR EACH ROW EXECUTE FUNCTION "listing_amenities_allowed"();

INSERT INTO "amenities" ("code", "name", "sort_order") VALUES
  ('wifi', 'Wi-Fi', 10),
  ('breakfast', 'Breakfast', 20),
  ('parking', 'Parking', 30),
  ('pool', 'Swimming pool', 40),
  ('air_conditioning', 'Air conditioning', 50),
  ('hot_water', 'Hot water', 60),
  ('restaurant', 'Restaurant', 70),
  ('mountain_view', 'Mountain view', 80),
  ('phone_charging', 'Phone charging', 90),
  ('reclining_seats', 'Reclining seats', 100),
  ('onboard_toilet', 'Toilet', 110),
  ('drinking_water', 'Drinking water', 120),
  ('licensed_guide', 'Licensed guide', 130),
  ('first_aid_trained', 'First-aid trained', 140),
  ('hotel_pickup', 'Hotel pickup', 150),
  ('own_transport', 'Own transport', 160),
  ('trekking_gear', 'Trekking gear provided', 170),
  ('meals_included', 'Meals included', 180),
  ('accommodation_included', 'Accommodation included', 190),
  ('transport_included', 'Transport included', 200),
  ('permits_included', 'Permits included', 210),
  ('guide_included', 'Guide included', 220),
  ('equipment_included', 'Equipment included', 230),
  ('insurance_included', 'Insurance included', 240),
  ('photos_video', 'Photos or video', 250),
  ('beginner_friendly', 'Beginner-friendly', 260);

-- Stays (hotels and their rooms); a room shows and matches its own and its hotel's amenities.
INSERT INTO "listing_type_amenities" ("listing_type_code", "amenity_code")
SELECT t.code, a.code
FROM (VALUES ('hotel'), ('hotel_room')) AS t(code)
CROSS JOIN (VALUES ('wifi'), ('breakfast'), ('parking'), ('pool'), ('air_conditioning'),
                   ('hot_water'), ('restaurant'), ('mountain_view')) AS a(code);

INSERT INTO "listing_type_amenities" ("listing_type_code", "amenity_code") VALUES
  ('bus_ticket', 'air_conditioning'),
  ('bus_ticket', 'wifi'),
  ('bus_ticket', 'phone_charging'),
  ('bus_ticket', 'reclining_seats'),
  ('bus_ticket', 'onboard_toilet'),
  ('bus_ticket', 'drinking_water'),
  ('guide_service', 'licensed_guide'),
  ('guide_service', 'first_aid_trained'),
  ('guide_service', 'hotel_pickup'),
  ('guide_service', 'own_transport'),
  ('guide_service', 'trekking_gear'),
  ('tour', 'meals_included'),
  ('tour', 'accommodation_included'),
  ('tour', 'transport_included'),
  ('tour', 'permits_included'),
  ('tour', 'guide_included'),
  ('activity', 'equipment_included'),
  ('activity', 'hotel_pickup'),
  ('activity', 'insurance_included'),
  ('activity', 'photos_video'),
  ('activity', 'beginner_friendly');

-- ============================================================================
-- 2. Listing photos (public while the listing is public; stored like documents)
-- ============================================================================

CREATE TYPE "photo_status" AS ENUM ('ACTIVE', 'REMOVED');

CREATE TABLE "listing_photos" (
  "id" UUID NOT NULL,
  "listing_id" UUID NOT NULL,
  -- Server-generated; never sent to clients.
  "storage_key" TEXT NOT NULL,
  "mime_type" TEXT NOT NULL,
  "size_bytes" INTEGER NOT NULL,
  -- Gallery order; 0 is the primary photo. Unique among active photos of a listing.
  "position" INTEGER NOT NULL,
  "status" "photo_status" NOT NULL DEFAULT 'ACTIVE',
  "uploaded_by_id" UUID,
  "removed_at" TIMESTAMPTZ(3),
  "removed_by_id" UUID,
  "removal_reason" TEXT,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "listing_photos_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "listing_photos_mime_chk" CHECK ("mime_type" IN ('image/jpeg', 'image/png', 'image/webp')),
  CONSTRAINT "listing_photos_size_chk" CHECK ("size_bytes" BETWEEN 1 AND 5242880),
  CONSTRAINT "listing_photos_position_chk" CHECK ("position" BETWEEN 0 AND 99),
  CONSTRAINT "listing_photos_removed_chk" CHECK (
    ("status" = 'REMOVED') = ("removed_at" IS NOT NULL)
    AND ("removal_reason" IS NULL OR length(btrim("removal_reason")) BETWEEN 1 AND 500))
);
CREATE UNIQUE INDEX "listing_photos_storage_key_key" ON "listing_photos"("storage_key");
CREATE UNIQUE INDEX "listing_photos_one_per_position"
  ON "listing_photos"("listing_id", "position") WHERE "status" = 'ACTIVE';
CREATE INDEX "listing_photos_listing_id_idx" ON "listing_photos"("listing_id");
ALTER TABLE "listing_photos"
  ADD CONSTRAINT "listing_photos_listing_id_fkey" FOREIGN KEY ("listing_id") REFERENCES "listings"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "listing_photos_uploaded_by_id_fkey" FOREIGN KEY ("uploaded_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT "listing_photos_removed_by_id_fkey" FOREIGN KEY ("removed_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- A removed photo stays removed (a tombstone: its object is deleted), and its file never changes.
CREATE FUNCTION "listing_photos_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'violates check constraint "listing_photos_kept_chk": photo records are kept'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'listing_photos_kept_chk';
  END IF;
  IF NEW."storage_key" IS DISTINCT FROM OLD."storage_key"
     OR NEW."listing_id" IS DISTINCT FROM OLD."listing_id"
     OR NEW."mime_type" IS DISTINCT FROM OLD."mime_type"
     OR NEW."size_bytes" IS DISTINCT FROM OLD."size_bytes"
     OR (OLD."status" = 'REMOVED' AND (NEW."status" <> 'REMOVED' OR NEW."position" IS DISTINCT FROM OLD."position")) THEN
    RAISE EXCEPTION 'violates check constraint "listing_photos_immutable_chk": a photo''s file never changes and a removed photo stays removed'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'listing_photos_immutable_chk';
  END IF;
  NEW."updated_at" := CURRENT_TIMESTAMP;
  RETURN NEW;
END $$;

CREATE TRIGGER "listing_photos_guard_trg"
  BEFORE UPDATE OR DELETE ON "listing_photos"
  FOR EACH ROW EXECUTE FUNCTION "listing_photos_guard"();

-- ============================================================================
-- 3. Reviews: verified (the booking's own customer, after the service), hidden by admins
-- ============================================================================

ALTER TABLE "reviews"
  ADD COLUMN "hidden_at" TIMESTAMPTZ(3),
  ADD COLUMN "hidden_by_id" UUID,
  ADD COLUMN "hidden_reason" TEXT;

ALTER TABLE "reviews"
  ADD CONSTRAINT "reviews_hidden_by_id_fkey" FOREIGN KEY ("hidden_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "reviews_title_chk" CHECK ("title" IS NULL OR length(btrim("title")) BETWEEN 1 AND 120),
  ADD CONSTRAINT "reviews_body_chk" CHECK ("body" IS NULL OR length(btrim("body")) BETWEEN 1 AND 2000),
  ADD CONSTRAINT "reviews_hidden_chk" CHECK (
    ("status" = 'HIDDEN') = ("hidden_at" IS NOT NULL)
    AND ("hidden_at" IS NULL) = ("hidden_by_id" IS NULL)
    AND ("hidden_at" IS NULL) = ("hidden_reason" IS NULL)
    AND ("hidden_reason" IS NULL OR length(btrim("hidden_reason")) BETWEEN 1 AND 500));

-- Who may review what (owner decision 2026-11-28): the trip's own customer, once the booked
-- service is over in Nepal time (the day after its last service date), for an item that was
-- confirmed and neither cancelled nor voided. Listing and provider are the item's. Money, rating
-- and author never change; only an admin hides (HIDDEN is final).
CREATE FUNCTION "reviews_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  item RECORD;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'violates check constraint "reviews_kept_chk": reviews are kept'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'reviews_kept_chk';
  END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT bi."status", bi."listing_id", bi."provider_id", bi."start_date", bi."end_date",
           bi."voided_at", t."customer_id"
      INTO item
      FROM "booking_items" bi JOIN "trips" t ON t."id" = bi."trip_id"
      WHERE bi."id" = NEW."booking_item_id";
    IF item."customer_id" IS DISTINCT FROM NEW."author_id"
       OR item."listing_id" IS DISTINCT FROM NEW."listing_id"
       OR item."provider_id" IS DISTINCT FROM NEW."provider_id"
       OR item."status" NOT IN ('CONFIRMED', 'IN_PROGRESS', 'COMPLETED')
       OR item."voided_at" IS NOT NULL
       OR COALESCE(item."end_date" - 1, item."start_date")
            >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kathmandu')::date
       OR NEW."status" <> 'PUBLISHED' THEN
      RAISE EXCEPTION 'violates check constraint "reviews_eligible_chk": only the customer, after the service, for a booking that took place'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'reviews_eligible_chk';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."booking_item_id" IS DISTINCT FROM OLD."booking_item_id"
     OR NEW."author_id" IS DISTINCT FROM OLD."author_id"
     OR NEW."listing_id" IS DISTINCT FROM OLD."listing_id"
     OR NEW."provider_id" IS DISTINCT FROM OLD."provider_id"
     OR NEW."rating" IS DISTINCT FROM OLD."rating"
     OR NEW."title" IS DISTINCT FROM OLD."title"
     OR NEW."body" IS DISTINCT FROM OLD."body"
     OR NEW."created_at" IS DISTINCT FROM OLD."created_at"
     OR (OLD."status" = 'HIDDEN' AND (NEW."status" <> 'HIDDEN'
         OR NEW."hidden_reason" IS DISTINCT FROM OLD."hidden_reason")) THEN
    RAISE EXCEPTION 'violates check constraint "reviews_immutable_chk": a review never changes, and a hidden review stays hidden'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'reviews_immutable_chk';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER "reviews_guard_trg"
  BEFORE INSERT OR UPDATE OR DELETE ON "reviews"
  FOR EACH ROW EXECUTE FUNCTION "reviews_guard"();

-- One optional photo per review: private (the author and admins) until an admin approves it.
CREATE TYPE "review_photo_status" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

CREATE TABLE "review_photos" (
  "id" UUID NOT NULL,
  "review_id" UUID NOT NULL,
  "storage_key" TEXT NOT NULL,
  "mime_type" TEXT NOT NULL,
  "size_bytes" INTEGER NOT NULL,
  "status" "review_photo_status" NOT NULL DEFAULT 'PENDING',
  "decided_at" TIMESTAMPTZ(3),
  "decided_by_id" UUID,
  "decision_note" TEXT,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "review_photos_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "review_photos_mime_chk" CHECK ("mime_type" IN ('image/jpeg', 'image/png', 'image/webp')),
  CONSTRAINT "review_photos_size_chk" CHECK ("size_bytes" BETWEEN 1 AND 5242880),
  CONSTRAINT "review_photos_decision_chk" CHECK (
    ("status" = 'PENDING') = ("decided_at" IS NULL)
    AND ("decided_at" IS NULL) = ("decided_by_id" IS NULL)
    AND ("status" <> 'REJECTED' OR "decision_note" IS NOT NULL)
    AND ("decision_note" IS NULL OR length(btrim("decision_note")) BETWEEN 1 AND 500))
);
CREATE UNIQUE INDEX "review_photos_review_id_key" ON "review_photos"("review_id");
CREATE UNIQUE INDEX "review_photos_storage_key_key" ON "review_photos"("storage_key");
CREATE INDEX "review_photos_status_idx" ON "review_photos"("status");
ALTER TABLE "review_photos"
  ADD CONSTRAINT "review_photos_review_id_fkey" FOREIGN KEY ("review_id") REFERENCES "reviews"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "review_photos_decided_by_id_fkey" FOREIGN KEY ("decided_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- A decided photo is final, and its file never changes.
CREATE FUNCTION "review_photos_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'violates check constraint "review_photos_kept_chk": review photo records are kept'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'review_photos_kept_chk';
  END IF;
  IF NEW."storage_key" IS DISTINCT FROM OLD."storage_key"
     OR NEW."review_id" IS DISTINCT FROM OLD."review_id"
     OR NEW."mime_type" IS DISTINCT FROM OLD."mime_type"
     OR NEW."size_bytes" IS DISTINCT FROM OLD."size_bytes"
     OR (OLD."status" <> 'PENDING' AND (NEW."status" IS DISTINCT FROM OLD."status"
         OR NEW."decision_note" IS DISTINCT FROM OLD."decision_note")) THEN
    RAISE EXCEPTION 'violates check constraint "review_photos_immutable_chk": a decided review photo is final'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'review_photos_immutable_chk';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER "review_photos_guard_trg"
  BEFORE UPDATE OR DELETE ON "review_photos"
  FOR EACH ROW EXECUTE FUNCTION "review_photos_guard"();
