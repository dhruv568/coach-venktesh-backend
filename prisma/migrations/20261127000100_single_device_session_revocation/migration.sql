BEGIN;

CREATE TYPE "SessionRevocationReason" AS ENUM ('LOGOUT', 'REPLACED', 'REVOKED');

ALTER TABLE "sessions"
ADD COLUMN "revoked_reason" "SessionRevocationReason";

-- Clean up any pre-existing duplicate active sessions before enforcing single active session per user.
WITH ranked AS (
  SELECT "id",
         ROW_NUMBER() OVER (PARTITION BY "user_id" ORDER BY "created_at" DESC, "id" DESC) AS rn
  FROM "sessions"
  WHERE "revoked_at" IS NULL
)
UPDATE "sessions" s
SET "revoked_at" = CURRENT_TIMESTAMP,
    "revoked_reason" = 'REPLACED'
FROM ranked r
WHERE s."id" = r."id" AND r.rn > 1;

CREATE UNIQUE INDEX "sessions_one_active_per_user_idx" ON "sessions"("user_id") WHERE "revoked_at" IS NULL;

COMMIT;
