BEGIN;

-- CreateEnum (idempotent)
DO $$ BEGIN
  CREATE TYPE "NotificationPlatform" AS ENUM ('ANDROID', 'IOS');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "NotificationCategory" AS ENUM (
    'GENERAL_ANNOUNCEMENT',
    'COURSE_UPDATE',
    'NEW_COURSE_ANNOUNCEMENT',
    'LIVE_SESSION_ANNOUNCEMENT',
    'LIVE_SESSION_REMINDER',
    'LIVE_SESSION_RESCHEDULED',
    'LIVE_SESSION_CANCELLED',
    'BOOKING_CONFIRMATION',
    'BOOKING_REMINDER',
    'BOOKING_RESCHEDULED',
    'BOOKING_CANCELLED',
    'SELECTED_USERS'
  );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "NotificationAudienceType" AS ENUM (
    'ALL_OPTED_IN',
    'COURSE_ENROLLED',
    'LIVE_SESSION_REGISTERED',
    'LIVE_SESSION_ELIGIBLE',
    'BOOKING_OWNER',
    'SELECTED_USERS'
  );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "NotificationCampaignStatus" AS ENUM (
    'DRAFT',
    'SCHEDULED',
    'QUEUED',
    'DISPATCHING',
    'COMPLETED',
    'PARTIALLY_FAILED',
    'FAILED',
    'CANCELLED'
  );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "NotificationJobStatus" AS ENUM (
    'PENDING',
    'PROCESSING',
    'RETRY_SCHEDULED',
    'PROVIDER_ACCEPTED',
    'PARTIAL_FAILURE',
    'FAILED',
    'CANCELLED',
    'SKIPPED'
  );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "NotificationDeliveryStatus" AS ENUM (
    'PENDING',
    'PROVIDER_ACCEPTED',
    'FAILED_TEMPORARY',
    'FAILED_PERMANENT',
    'INVALID_TOKEN_REMOVED',
    'SKIPPED'
  );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AlterTable notification_hook_events
ALTER TABLE "notification_hook_events"
  ADD COLUMN IF NOT EXISTS "dedupe_key" VARCHAR(160),
  ADD COLUMN IF NOT EXISTS "campaign_id" UUID,
  ADD COLUMN IF NOT EXISTS "processed_at" TIMESTAMPTZ(6);

-- CreateTable notification_devices
CREATE TABLE IF NOT EXISTS "notification_devices" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "user_id" UUID NOT NULL,
    "session_id" UUID,
    "token_hash" VARCHAR(64) NOT NULL,
    "token" VARCHAR(512) NOT NULL,
    "platform" "NotificationPlatform" NOT NULL,
    "notifications_enabled" BOOLEAN NOT NULL DEFAULT true,
    "app_version" VARCHAR(40),
    "device_label" VARCHAR(120),
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "registered_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "token_refreshed_at" TIMESTAMPTZ(6),
    "invalidated_at" TIMESTAMPTZ(6),
    "invalidation_reason" VARCHAR(120),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notification_devices_pkey" PRIMARY KEY ("id")
);

-- CreateTable notification_campaigns
CREATE TABLE IF NOT EXISTS "notification_campaigns" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "category" "NotificationCategory" NOT NULL,
    "audience_type" "NotificationAudienceType" NOT NULL,
    "entity_type" VARCHAR(40),
    "entity_id" UUID,
    "selected_user_ids" JSONB,
    "title" VARCHAR(120) NOT NULL,
    "body" VARCHAR(500) NOT NULL,
    "channel_id" VARCHAR(40) NOT NULL DEFAULT 'announcements',
    "route" VARCHAR(200),
    "data_payload" JSONB NOT NULL DEFAULT '{}'::jsonb,
    "scheduled_for" TIMESTAMPTZ(6),
    "status" "NotificationCampaignStatus" NOT NULL DEFAULT 'QUEUED',
    "idempotency_key" VARCHAR(160),
    "created_by_user_id" UUID,
    "target_user_count" INTEGER NOT NULL DEFAULT 0,
    "target_device_count" INTEGER NOT NULL DEFAULT 0,
    "accepted_count" INTEGER NOT NULL DEFAULT 0,
    "failed_count" INTEGER NOT NULL DEFAULT 0,
    "skipped_count" INTEGER NOT NULL DEFAULT 0,
    "dispatched_at" TIMESTAMPTZ(6),
    "completed_at" TIMESTAMPTZ(6),
    "cancelled_at" TIMESTAMPTZ(6),
    "last_error_summary" VARCHAR(300),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notification_campaigns_pkey" PRIMARY KEY ("id")
);

-- CreateTable notification_jobs
CREATE TABLE IF NOT EXISTS "notification_jobs" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "campaign_id" UUID NOT NULL,
    "idempotency_key" VARCHAR(160) NOT NULL,
    "status" "NotificationJobStatus" NOT NULL DEFAULT 'PENDING',
    "run_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "max_attempts" INTEGER NOT NULL DEFAULT 4,
    "locked_at" TIMESTAMPTZ(6),
    "locked_by" VARCHAR(80),
    "last_attempt_at" TIMESTAMPTZ(6),
    "next_retry_at" TIMESTAMPTZ(6),
    "completed_at" TIMESTAMPTZ(6),
    "last_error_code" VARCHAR(80),
    "last_error_summary" VARCHAR(300),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notification_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable notification_deliveries
CREATE TABLE IF NOT EXISTS "notification_deliveries" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "campaign_id" UUID NOT NULL,
    "job_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "device_id" UUID,
    "delivery_key" VARCHAR(160) NOT NULL,
    "platform" "NotificationPlatform",
    "status" "NotificationDeliveryStatus" NOT NULL DEFAULT 'PENDING',
    "provider_accepted" BOOLEAN NOT NULL DEFAULT false,
    "delivery_confirmed" BOOLEAN NOT NULL DEFAULT false,
    "provider_message_id" VARCHAR(200),
    "provider_error_code" VARCHAR(100),
    "provider_error_message" VARCHAR(300),
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "last_attempt_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notification_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "notification_hook_events_dedupe_key_key" ON "notification_hook_events"("dedupe_key");
CREATE UNIQUE INDEX IF NOT EXISTS "notification_devices_token_hash_key" ON "notification_devices"("token_hash");
CREATE INDEX IF NOT EXISTS "notification_devices_user_id_is_active_notifications_enabled_idx" ON "notification_devices"("user_id", "is_active", "notifications_enabled");
CREATE INDEX IF NOT EXISTS "notification_devices_session_id_is_active_idx" ON "notification_devices"("session_id", "is_active");
CREATE INDEX IF NOT EXISTS "notification_devices_platform_is_active_idx" ON "notification_devices"("platform", "is_active");

CREATE UNIQUE INDEX IF NOT EXISTS "notification_campaigns_idempotency_key_key" ON "notification_campaigns"("idempotency_key");
CREATE INDEX IF NOT EXISTS "notification_campaigns_status_scheduled_for_idx" ON "notification_campaigns"("status", "scheduled_for");
CREATE INDEX IF NOT EXISTS "notification_campaigns_category_created_at_idx" ON "notification_campaigns"("category", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "notification_campaigns_created_at_idx" ON "notification_campaigns"("created_at" DESC);

CREATE UNIQUE INDEX IF NOT EXISTS "notification_jobs_idempotency_key_key" ON "notification_jobs"("idempotency_key");
CREATE INDEX IF NOT EXISTS "notification_jobs_status_run_at_idx" ON "notification_jobs"("status", "run_at");
CREATE INDEX IF NOT EXISTS "notification_jobs_campaign_id_idx" ON "notification_jobs"("campaign_id");

CREATE UNIQUE INDEX IF NOT EXISTS "notification_deliveries_delivery_key_key" ON "notification_deliveries"("delivery_key");
CREATE INDEX IF NOT EXISTS "notification_deliveries_user_id_created_at_idx" ON "notification_deliveries"("user_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "notification_deliveries_campaign_id_status_idx" ON "notification_deliveries"("campaign_id", "status");
CREATE INDEX IF NOT EXISTS "notification_deliveries_job_id_status_idx" ON "notification_deliveries"("job_id", "status");

-- AddForeignKey
ALTER TABLE "notification_hook_events"
  DROP CONSTRAINT IF EXISTS "notification_hook_events_campaign_id_fkey",
  ADD CONSTRAINT "notification_hook_events_campaign_id_fkey"
  FOREIGN KEY ("campaign_id") REFERENCES "notification_campaigns"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "notification_devices"
  DROP CONSTRAINT IF EXISTS "notification_devices_user_id_fkey",
  ADD CONSTRAINT "notification_devices_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "notification_devices"
  DROP CONSTRAINT IF EXISTS "notification_devices_session_id_fkey",
  ADD CONSTRAINT "notification_devices_session_id_fkey"
  FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "notification_campaigns"
  DROP CONSTRAINT IF EXISTS "notification_campaigns_created_by_user_id_fkey",
  ADD CONSTRAINT "notification_campaigns_created_by_user_id_fkey"
  FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "notification_jobs"
  DROP CONSTRAINT IF EXISTS "notification_jobs_campaign_id_fkey",
  ADD CONSTRAINT "notification_jobs_campaign_id_fkey"
  FOREIGN KEY ("campaign_id") REFERENCES "notification_campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "notification_deliveries"
  DROP CONSTRAINT IF EXISTS "notification_deliveries_campaign_id_fkey",
  ADD CONSTRAINT "notification_deliveries_campaign_id_fkey"
  FOREIGN KEY ("campaign_id") REFERENCES "notification_campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "notification_deliveries"
  DROP CONSTRAINT IF EXISTS "notification_deliveries_job_id_fkey",
  ADD CONSTRAINT "notification_deliveries_job_id_fkey"
  FOREIGN KEY ("job_id") REFERENCES "notification_jobs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "notification_deliveries"
  DROP CONSTRAINT IF EXISTS "notification_deliveries_user_id_fkey",
  ADD CONSTRAINT "notification_deliveries_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "notification_deliveries"
  DROP CONSTRAINT IF EXISTS "notification_deliveries_device_id_fkey",
  ADD CONSTRAINT "notification_deliveries_device_id_fkey"
  FOREIGN KEY ("device_id") REFERENCES "notification_devices"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Seed least-privilege notification permissions
INSERT INTO "role_permissions" ("role", "permission") VALUES
  ('ADMIN', 'notifications:read'),
  ('SUPER_ADMIN', 'notifications:read'),
  ('SUPER_ADMIN', 'notifications:send')
ON CONFLICT ("role", "permission") DO NOTHING;

-- Restricted runtime DML grants for coach_api (no DDL; delivery/campaign audit logs are non-deletable)
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "notification_devices" TO "coach_api";
GRANT SELECT, INSERT, UPDATE ON TABLE "notification_campaigns", "notification_jobs", "notification_deliveries" TO "coach_api";

COMMIT;
