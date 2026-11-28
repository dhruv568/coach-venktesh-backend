BEGIN;

-- AlterTable bookings
ALTER TABLE "bookings"
  ADD COLUMN IF NOT EXISTS "zoom_meeting_id" VARCHAR(64),
  ADD COLUMN IF NOT EXISTS "zoom_meeting_uuid" VARCHAR(128),
  ADD COLUMN IF NOT EXISTS "zoom_join_url" VARCHAR(1000),
  ADD COLUMN IF NOT EXISTS "zoom_start_url" TEXT,
  ADD COLUMN IF NOT EXISTS "zoom_meeting_status" VARCHAR(40),
  ADD COLUMN IF NOT EXISTS "zoom_sync_error" VARCHAR(300),
  ADD COLUMN IF NOT EXISTS "zoom_last_synced_at" TIMESTAMPTZ(6);

-- AlterTable live_sessions
ALTER TABLE "live_sessions"
  ADD COLUMN IF NOT EXISTS "thumbnail_reference" VARCHAR(500),
  ADD COLUMN IF NOT EXISTS "timezone" VARCHAR(64) NOT NULL DEFAULT 'Asia/Kolkata',
  ADD COLUMN IF NOT EXISTS "zoom_meeting_id" VARCHAR(64),
  ADD COLUMN IF NOT EXISTS "zoom_meeting_uuid" VARCHAR(128),
  ADD COLUMN IF NOT EXISTS "zoom_host_user_id" VARCHAR(128),
  ADD COLUMN IF NOT EXISTS "zoom_join_url" VARCHAR(1000),
  ADD COLUMN IF NOT EXISTS "zoom_start_url" TEXT,
  ADD COLUMN IF NOT EXISTS "zoom_passcode" VARCHAR(64),
  ADD COLUMN IF NOT EXISTS "zoom_meeting_status" VARCHAR(40),
  ADD COLUMN IF NOT EXISTS "zoom_sync_error" VARCHAR(300),
  ADD COLUMN IF NOT EXISTS "zoom_last_synced_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "cancelled_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "cancellation_reason" VARCHAR(500);

-- CreateTable live_session_participants
CREATE TABLE IF NOT EXISTS "live_session_participants" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "session_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "granted_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "live_session_participants_pkey" PRIMARY KEY ("id")
);

-- CreateTable zoom_webhook_events
CREATE TABLE IF NOT EXISTS "zoom_webhook_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "event_id" VARCHAR(128) NOT NULL,
    "event_type" VARCHAR(80) NOT NULL,
    "payload_hash" VARCHAR(64) NOT NULL,
    "zoom_meeting_id" VARCHAR(64),
    "event_timestamp" TIMESTAMPTZ(6),
    "status" VARCHAR(30) NOT NULL DEFAULT 'PROCESSED',
    "error_summary" VARCHAR(300),
    "processed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "zoom_webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable notification_hook_events
CREATE TABLE IF NOT EXISTS "notification_hook_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "hook_type" VARCHAR(60) NOT NULL,
    "entity_type" VARCHAR(40) NOT NULL,
    "entity_id" UUID NOT NULL,
    "target_audience" VARCHAR(40) NOT NULL,
    "title" VARCHAR(200) NOT NULL,
    "payload" JSONB NOT NULL,
    "scheduled_for" TIMESTAMPTZ(6),
    "status" VARCHAR(40) NOT NULL DEFAULT 'PREPARED_NO_PROVIDER',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notification_hook_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "bookings_zoom_meeting_id_key" ON "bookings"("zoom_meeting_id");
CREATE UNIQUE INDEX IF NOT EXISTS "live_sessions_zoom_meeting_id_key" ON "live_sessions"("zoom_meeting_id");
CREATE UNIQUE INDEX IF NOT EXISTS "live_session_participants_session_id_user_id_key" ON "live_session_participants"("session_id", "user_id");
CREATE INDEX IF NOT EXISTS "live_session_participants_user_id_idx" ON "live_session_participants"("user_id");
CREATE UNIQUE INDEX IF NOT EXISTS "zoom_webhook_events_event_id_key" ON "zoom_webhook_events"("event_id");
CREATE UNIQUE INDEX IF NOT EXISTS "zoom_webhook_events_payload_hash_key" ON "zoom_webhook_events"("payload_hash");
CREATE INDEX IF NOT EXISTS "zoom_webhook_events_event_type_processed_at_idx" ON "zoom_webhook_events"("event_type", "processed_at" DESC);
CREATE INDEX IF NOT EXISTS "zoom_webhook_events_zoom_meeting_id_idx" ON "zoom_webhook_events"("zoom_meeting_id");
CREATE INDEX IF NOT EXISTS "notification_hook_events_entity_type_entity_id_created_at_idx" ON "notification_hook_events"("entity_type", "entity_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "notification_hook_events_hook_type_status_idx" ON "notification_hook_events"("hook_type", "status");

-- AddForeignKey
ALTER TABLE "live_session_participants"
  DROP CONSTRAINT IF EXISTS "live_session_participants_session_id_fkey",
  ADD CONSTRAINT "live_session_participants_session_id_fkey"
  FOREIGN KEY ("session_id") REFERENCES "live_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "live_session_participants"
  DROP CONSTRAINT IF EXISTS "live_session_participants_user_id_fkey",
  ADD CONSTRAINT "live_session_participants_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "live_session_participants"
  DROP CONSTRAINT IF EXISTS "live_session_participants_granted_by_user_id_fkey",
  ADD CONSTRAINT "live_session_participants_granted_by_user_id_fkey"
  FOREIGN KEY ("granted_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Seed Super Admin host start permission
INSERT INTO "role_permissions" ("role", "permission")
VALUES ('SUPER_ADMIN', 'live_sessions:host_start')
ON CONFLICT ("role", "permission") DO NOTHING;

-- Runtime role grants
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "live_session_participants" TO "coach_api";
GRANT SELECT, INSERT, UPDATE ON TABLE "zoom_webhook_events", "notification_hook_events" TO "coach_api";

COMMIT;
