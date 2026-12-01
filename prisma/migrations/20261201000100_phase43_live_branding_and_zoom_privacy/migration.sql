BEGIN;

-- Phase 43: Add booking zoom passcode storage and configurable per-session live branding fields
ALTER TABLE "bookings"
  ADD COLUMN IF NOT EXISTS "zoom_passcode" VARCHAR(64);

ALTER TABLE "live_sessions"
  ADD COLUMN IF NOT EXISTS "coach_subtitle" VARCHAR(160),
  ADD COLUMN IF NOT EXISTS "joining_note" VARCHAR(200);

COMMIT;
