BEGIN;

-- CreateEnum (idempotent)
DO $$ BEGIN
  CREATE TYPE "ChatConversationStatus" AS ENUM ('OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "ChatSenderRole" AS ENUM ('STUDENT', 'SUPPORT_ADMIN');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "ChatMessageType" AS ENUM ('TEXT', 'IMAGE', 'DOCUMENT', 'VOICE', 'SYSTEM');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "ChatAttachmentScanStatus" AS ENUM ('PENDING', 'CLEAN', 'INFECTED', 'REJECTED');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "ChatReportStatus" AS ENUM ('OPEN', 'UNDER_REVIEW', 'ACTION_TAKEN', 'DISMISSED');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- CreateTable chat_conversations
CREATE TABLE IF NOT EXISTS "chat_conversations" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "student_user_id" UUID NOT NULL,
  "status" "ChatConversationStatus" NOT NULL DEFAULT 'OPEN',
  "assigned_admin_id" UUID,
  "student_blocked" BOOLEAN NOT NULL DEFAULT false,
  "student_blocked_at" TIMESTAMPTZ(6),
  "last_message_at" TIMESTAMPTZ(6),
  "last_message_preview" VARCHAR(160),
  "last_message_sender_role" "ChatSenderRole",
  "student_unread_count" INTEGER NOT NULL DEFAULT 0,
  "admin_unread_count" INTEGER NOT NULL DEFAULT 0,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "chat_conversations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "chat_conversations_student_unread_nonnegative" CHECK ("student_unread_count" >= 0),
  CONSTRAINT "chat_conversations_admin_unread_nonnegative" CHECK ("admin_unread_count" >= 0)
);

-- CreateTable chat_messages
CREATE TABLE IF NOT EXISTS "chat_messages" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "conversation_id" UUID NOT NULL,
  "sender_user_id" UUID NOT NULL,
  "sender_role" "ChatSenderRole" NOT NULL,
  "client_message_id" VARCHAR(128) NOT NULL,
  "message_type" "ChatMessageType" NOT NULL DEFAULT 'TEXT',
  "text_content" TEXT,
  "delivered_at" TIMESTAMPTZ(6),
  "read_at" TIMESTAMPTZ(6),
  "read_by_user_id" UUID,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "chat_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable chat_attachments
CREATE TABLE IF NOT EXISTS "chat_attachments" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "message_id" UUID NOT NULL,
  "storage_provider" VARCHAR(40) NOT NULL,
  "storage_key" VARCHAR(500) NOT NULL,
  "original_file_name" VARCHAR(255) NOT NULL,
  "mime_type" VARCHAR(100) NOT NULL,
  "file_size_bytes" INTEGER NOT NULL,
  "duration_seconds" INTEGER,
  "scan_status" "ChatAttachmentScanStatus" NOT NULL DEFAULT 'PENDING',
  "scanned_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "chat_attachments_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "chat_attachments_size_positive" CHECK ("file_size_bytes" > 0)
);

-- CreateTable chat_reports
CREATE TABLE IF NOT EXISTS "chat_reports" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "reporter_user_id" UUID NOT NULL,
  "conversation_id" UUID NOT NULL,
  "message_id" UUID,
  "reason" VARCHAR(120) NOT NULL,
  "details" VARCHAR(1000),
  "status" "ChatReportStatus" NOT NULL DEFAULT 'OPEN',
  "reviewed_by_user_id" UUID,
  "reviewed_at" TIMESTAMPTZ(6),
  "moderation_notes" VARCHAR(1000),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "chat_reports_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "chat_conversations_student_user_id_key" ON "chat_conversations"("student_user_id");
CREATE INDEX IF NOT EXISTS "chat_conversations_status_last_message_at_idx" ON "chat_conversations"("status", "last_message_at" DESC);
CREATE INDEX IF NOT EXISTS "chat_conversations_assigned_admin_id_status_last_message_at_idx" ON "chat_conversations"("assigned_admin_id", "status", "last_message_at" DESC);
CREATE INDEX IF NOT EXISTS "chat_conversations_admin_unread_count_last_message_at_idx" ON "chat_conversations"("admin_unread_count", "last_message_at" DESC);
CREATE INDEX IF NOT EXISTS "chat_conversations_last_message_at_id_idx" ON "chat_conversations"("last_message_at" DESC, "id");

CREATE UNIQUE INDEX IF NOT EXISTS "chat_messages_conversation_id_sender_user_id_client_message_id_key"
  ON "chat_messages"("conversation_id", "sender_user_id", "client_message_id");
CREATE INDEX IF NOT EXISTS "chat_messages_conversation_id_created_at_id_idx"
  ON "chat_messages"("conversation_id", "created_at" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "chat_messages_conversation_id_sender_role_read_at_idx"
  ON "chat_messages"("conversation_id", "sender_role", "read_at");
CREATE INDEX IF NOT EXISTS "chat_messages_sender_user_id_created_at_idx"
  ON "chat_messages"("sender_user_id", "created_at" DESC);

CREATE INDEX IF NOT EXISTS "chat_attachments_message_id_idx" ON "chat_attachments"("message_id");
CREATE INDEX IF NOT EXISTS "chat_attachments_scan_status_idx" ON "chat_attachments"("scan_status");

CREATE INDEX IF NOT EXISTS "chat_reports_status_created_at_idx" ON "chat_reports"("status", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "chat_reports_conversation_id_created_at_idx" ON "chat_reports"("conversation_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "chat_reports_reporter_user_id_created_at_idx" ON "chat_reports"("reporter_user_id", "created_at" DESC);

-- AddForeignKey
ALTER TABLE "chat_conversations"
  DROP CONSTRAINT IF EXISTS "chat_conversations_student_user_id_fkey",
  ADD CONSTRAINT "chat_conversations_student_user_id_fkey"
  FOREIGN KEY ("student_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "chat_conversations"
  DROP CONSTRAINT IF EXISTS "chat_conversations_assigned_admin_id_fkey",
  ADD CONSTRAINT "chat_conversations_assigned_admin_id_fkey"
  FOREIGN KEY ("assigned_admin_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "chat_messages"
  DROP CONSTRAINT IF EXISTS "chat_messages_conversation_id_fkey",
  ADD CONSTRAINT "chat_messages_conversation_id_fkey"
  FOREIGN KEY ("conversation_id") REFERENCES "chat_conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "chat_messages"
  DROP CONSTRAINT IF EXISTS "chat_messages_sender_user_id_fkey",
  ADD CONSTRAINT "chat_messages_sender_user_id_fkey"
  FOREIGN KEY ("sender_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "chat_attachments"
  DROP CONSTRAINT IF EXISTS "chat_attachments_message_id_fkey",
  ADD CONSTRAINT "chat_attachments_message_id_fkey"
  FOREIGN KEY ("message_id") REFERENCES "chat_messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "chat_reports"
  DROP CONSTRAINT IF EXISTS "chat_reports_reporter_user_id_fkey",
  ADD CONSTRAINT "chat_reports_reporter_user_id_fkey"
  FOREIGN KEY ("reporter_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "chat_reports"
  DROP CONSTRAINT IF EXISTS "chat_reports_reviewed_by_user_id_fkey",
  ADD CONSTRAINT "chat_reports_reviewed_by_user_id_fkey"
  FOREIGN KEY ("reviewed_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "chat_reports"
  DROP CONSTRAINT IF EXISTS "chat_reports_conversation_id_fkey",
  ADD CONSTRAINT "chat_reports_conversation_id_fkey"
  FOREIGN KEY ("conversation_id") REFERENCES "chat_conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "chat_reports"
  DROP CONSTRAINT IF EXISTS "chat_reports_message_id_fkey",
  ADD CONSTRAINT "chat_reports_message_id_fkey"
  FOREIGN KEY ("message_id") REFERENCES "chat_messages"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Seed Super Admin chat permissions
INSERT INTO "role_permissions" ("role", "permission") VALUES
  ('SUPER_ADMIN', 'chat:read'),
  ('SUPER_ADMIN', 'chat:reply'),
  ('SUPER_ADMIN', 'chat:moderate')
ON CONFLICT ("role", "permission") DO NOTHING;

-- Runtime DML grants for coach_api (no DELETE on chat tables: auditable, non-disappearing support records)
GRANT SELECT, INSERT, UPDATE ON TABLE "chat_conversations" TO "coach_api";
GRANT SELECT, INSERT, UPDATE ON TABLE "chat_messages" TO "coach_api";
GRANT SELECT, INSERT, UPDATE ON TABLE "chat_attachments" TO "coach_api";
GRANT SELECT, INSERT, UPDATE ON TABLE "chat_reports" TO "coach_api";

COMMIT;
