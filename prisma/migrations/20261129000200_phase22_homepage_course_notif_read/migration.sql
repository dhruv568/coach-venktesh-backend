BEGIN;

-- AlterTable courses: add marketing/validity/delivery/outcomes metadata
ALTER TABLE "courses"
  ADD COLUMN IF NOT EXISTS "original_price_minor" INTEGER,
  ADD COLUMN IF NOT EXISTS "validity_label" VARCHAR(80),
  ADD COLUMN IF NOT EXISTS "validity_days" INTEGER,
  ADD COLUMN IF NOT EXISTS "delivery_label" VARCHAR(80),
  ADD COLUMN IF NOT EXISTS "delivery_mode" VARCHAR(40),
  ADD COLUMN IF NOT EXISTS "is_new" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "outcomes" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

DO $$ BEGIN
  ALTER TABLE "courses"
    ADD CONSTRAINT "courses_original_price_nonnegative"
    CHECK ("original_price_minor" IS NULL OR "original_price_minor" >= 0);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "courses"
    ADD CONSTRAINT "courses_validity_days_range"
    CHECK ("validity_days" IS NULL OR ("validity_days" >= 1 AND "validity_days" <= 36500));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS "courses_is_featured_publication_status_visibility_idx"
  ON "courses"("is_featured", "publication_status", "visibility");

-- AlterTable lessons: add thumbnail_reference
ALTER TABLE "lessons"
  ADD COLUMN IF NOT EXISTS "thumbnail_reference" VARCHAR(500);

-- AlterTable notification_deliveries: add persistent read status
ALTER TABLE "notification_deliveries"
  ADD COLUMN IF NOT EXISTS "is_read" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "read_at" TIMESTAMPTZ(6);

CREATE INDEX IF NOT EXISTS "notification_deliveries_user_id_status_is_read_created_at_idx"
  ON "notification_deliveries"("user_id", "status", "is_read", "created_at" DESC);

COMMIT;
