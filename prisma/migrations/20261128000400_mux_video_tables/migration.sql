BEGIN;

-- AlterTable lessons
ALTER TABLE "lessons"
  ADD COLUMN "mux_upload_id" VARCHAR(128),
  ADD COLUMN "mux_playback_policy" VARCHAR(20),
  ADD COLUMN "video_title" VARCHAR(200),
  ADD COLUMN "video_description" TEXT,
  ADD COLUMN "upload_requested_at" TIMESTAMPTZ(6),
  ADD COLUMN "video_uploaded_at" TIMESTAMPTZ(6),
  ADD COLUMN "video_ready_at" TIMESTAMPTZ(6),
  ADD COLUMN "video_last_synced_at" TIMESTAMPTZ(6);

-- CreateTable lesson_video_history
CREATE TABLE "lesson_video_history" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "lesson_id" UUID NOT NULL,
    "mux_upload_id" VARCHAR(128),
    "mux_asset_id" VARCHAR(128),
    "mux_playback_id" VARCHAR(128),
    "playback_policy" VARCHAR(20),
    "processing_status" "VideoProcessingStatus" NOT NULL,
    "duration_seconds" INTEGER,
    "action" VARCHAR(40) NOT NULL,
    "error_summary" VARCHAR(300),
    "actor_user_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "lesson_video_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable mux_webhook_events
CREATE TABLE "mux_webhook_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "event_id" VARCHAR(128) NOT NULL,
    "event_type" VARCHAR(80) NOT NULL,
    "payload_hash" VARCHAR(64) NOT NULL,
    "mux_object_id" VARCHAR(128),
    "event_created_at" TIMESTAMPTZ(6),
    "status" VARCHAR(30) NOT NULL DEFAULT 'PROCESSED',
    "error_summary" VARCHAR(300),
    "processed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mux_webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "lessons_mux_upload_id_key" ON "lessons"("mux_upload_id");
CREATE INDEX "lessons_mux_asset_id_idx" ON "lessons"("mux_asset_id");
CREATE INDEX "lesson_video_history_lesson_id_created_at_idx" ON "lesson_video_history"("lesson_id", "created_at" DESC);
CREATE UNIQUE INDEX "mux_webhook_events_event_id_key" ON "mux_webhook_events"("event_id");
CREATE UNIQUE INDEX "mux_webhook_events_payload_hash_key" ON "mux_webhook_events"("payload_hash");
CREATE INDEX "mux_webhook_events_event_type_processed_at_idx" ON "mux_webhook_events"("event_type", "processed_at" DESC);

-- AddForeignKey
ALTER TABLE "lesson_video_history"
  ADD CONSTRAINT "lesson_video_history_lesson_id_fkey"
  FOREIGN KEY ("lesson_id") REFERENCES "lessons"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Runtime role grants
GRANT SELECT, INSERT, UPDATE ON TABLE "lesson_video_history", "mux_webhook_events" TO "coach_api";

COMMIT;
