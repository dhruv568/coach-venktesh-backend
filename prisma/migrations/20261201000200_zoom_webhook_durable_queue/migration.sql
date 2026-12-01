BEGIN;

-- Phase 43: Durable Zoom webhook inbox, bounded retry scheduling, and lock recovery columns
ALTER TABLE "zoom_webhook_events"
  ADD COLUMN IF NOT EXISTS "payload" JSONB,
  ADD COLUMN IF NOT EXISTS "request_id" VARCHAR(64),
  ADD COLUMN IF NOT EXISTS "attempt_count" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "max_attempts" INTEGER NOT NULL DEFAULT 5,
  ADD COLUMN IF NOT EXISTS "locked_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "locked_by" VARCHAR(80),
  ADD COLUMN IF NOT EXISTS "last_attempt_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "next_retry_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "received_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP;

CREATE INDEX IF NOT EXISTS "zoom_webhook_events_status_next_retry_at_idx"
  ON "zoom_webhook_events"("status", "next_retry_at");

COMMIT;
