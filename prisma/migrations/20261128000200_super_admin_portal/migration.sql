BEGIN;

-- CreateEnum
CREATE TYPE "CourseVisibility" AS ENUM ('PUBLIC', 'UNLISTED', 'ENROLLED_ONLY');

-- CreateEnum
CREATE TYPE "VideoProcessingStatus" AS ENUM ('NOT_UPLOADED', 'UPLOADING', 'PROCESSING', 'READY', 'FAILED');

-- CreateEnum
CREATE TYPE "AuditResult" AS ENUM ('SUCCESS', 'FAILURE', 'DENIED');

-- CreateEnum
CREATE TYPE "OperationEventCategory" AS ENUM ('API_ERROR', 'BACKGROUND_JOB', 'INTEGRATION');

-- CreateEnum
CREATE TYPE "OperationEventStatus" AS ENUM ('FAILED', 'RETRYING', 'RESOLVED');

-- CreateEnum
CREATE TYPE "ConfigVersionStatus" AS ENUM ('DRAFT', 'PUBLISHED', 'ARCHIVED');

-- AlterTable sessions
ALTER TABLE "sessions" ADD COLUMN "last_reverified_at" TIMESTAMPTZ(6);

-- AlterTable courses
ALTER TABLE "courses"
  ADD COLUMN "visibility" "CourseVisibility" NOT NULL DEFAULT 'PUBLIC',
  ADD COLUMN "is_featured" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable course_modules
CREATE TABLE "course_modules" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "course_id" UUID NOT NULL,
    "title" VARCHAR(200) NOT NULL,
    "description" VARCHAR(1000),
    "display_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "course_modules_pkey" PRIMARY KEY ("id")
);

-- AlterTable lessons
ALTER TABLE "lessons"
  ADD COLUMN "module_id" UUID,
  ADD COLUMN "media_provider" VARCHAR(40),
  ADD COLUMN "mux_asset_id" VARCHAR(128),
  ADD COLUMN "mux_playback_id" VARCHAR(128),
  ADD COLUMN "video_processing_status" "VideoProcessingStatus" NOT NULL DEFAULT 'NOT_UPLOADED',
  ADD COLUMN "video_error_summary" VARCHAR(300);

-- CreateTable role_permissions
CREATE TABLE "role_permissions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "role" "UserRole" NOT NULL,
    "permission" VARCHAR(80) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "role_permissions_pkey" PRIMARY KEY ("id")
);

-- CreateTable admin_audit_logs
CREATE TABLE "admin_audit_logs" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "actor_user_id" UUID,
    "actor_role" "UserRole",
    "action_type" VARCHAR(100) NOT NULL,
    "target_resource" VARCHAR(100) NOT NULL,
    "target_id" VARCHAR(128),
    "previous_values" JSONB,
    "updated_values" JSONB,
    "result" "AuditResult" NOT NULL,
    "error_summary" VARCHAR(300),
    "request_id" VARCHAR(64) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "admin_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable auth_failure_logs
CREATE TABLE "auth_failure_logs" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "user_id" UUID,
    "phone_masked" VARCHAR(32) NOT NULL,
    "phone_hash" VARCHAR(64) NOT NULL,
    "reason" VARCHAR(80) NOT NULL,
    "request_id" VARCHAR(64),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "auth_failure_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable system_operation_events
CREATE TABLE "system_operation_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "category" "OperationEventCategory" NOT NULL,
    "operation_name" VARCHAR(120) NOT NULL,
    "status" "OperationEventStatus" NOT NULL DEFAULT 'FAILED',
    "sanitized_message" VARCHAR(300) NOT NULL,
    "metadata" JSONB,
    "request_id" VARCHAR(64),
    "retry_count" INTEGER NOT NULL DEFAULT 0,
    "retried_at" TIMESTAMPTZ(6),
    "resolved_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "system_operation_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable remote_config_versions
CREATE TABLE "remote_config_versions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "version_number" INTEGER NOT NULL,
    "status" "ConfigVersionStatus" NOT NULL DEFAULT 'DRAFT',
    "config_payload" JSONB NOT NULL,
    "change_summary" VARCHAR(500),
    "created_by_user_id" UUID,
    "published_by_user_id" UUID,
    "published_at" TIMESTAMPTZ(6),
    "restored_from_version_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "remote_config_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable troubleshooting_operations
CREATE TABLE "troubleshooting_operations" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "action_key" VARCHAR(100) NOT NULL,
    "target_type" VARCHAR(60),
    "target_id" VARCHAR(128),
    "idempotency_key" VARCHAR(128),
    "actor_user_id" UUID NOT NULL,
    "status" VARCHAR(30) NOT NULL,
    "impact_preview" JSONB,
    "execution_result" JSONB,
    "rollback_data" JSONB,
    "rolled_back_at" TIMESTAMPTZ(6),
    "request_id" VARCHAR(64) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "troubleshooting_operations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "course_modules_course_id_display_order_idx" ON "course_modules"("course_id", "display_order");

-- CreateIndex
CREATE INDEX "role_permissions_role_idx" ON "role_permissions"("role");

-- CreateIndex
CREATE UNIQUE INDEX "role_permissions_role_permission_key" ON "role_permissions"("role", "permission");

-- CreateIndex
CREATE INDEX "admin_audit_logs_created_at_idx" ON "admin_audit_logs"("created_at" DESC);

-- CreateIndex
CREATE INDEX "admin_audit_logs_actor_user_id_created_at_idx" ON "admin_audit_logs"("actor_user_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "admin_audit_logs_action_type_created_at_idx" ON "admin_audit_logs"("action_type", "created_at" DESC);

-- CreateIndex
CREATE INDEX "auth_failure_logs_phone_hash_created_at_idx" ON "auth_failure_logs"("phone_hash", "created_at" DESC);

-- CreateIndex
CREATE INDEX "auth_failure_logs_user_id_created_at_idx" ON "auth_failure_logs"("user_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "auth_failure_logs_created_at_idx" ON "auth_failure_logs"("created_at" DESC);

-- CreateIndex
CREATE INDEX "system_operation_events_category_status_created_at_idx" ON "system_operation_events"("category", "status", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "remote_config_versions_version_number_key" ON "remote_config_versions"("version_number");

-- CreateIndex
CREATE INDEX "remote_config_versions_status_version_number_idx" ON "remote_config_versions"("status", "version_number" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "troubleshooting_operations_idempotency_key_key" ON "troubleshooting_operations"("idempotency_key");

-- CreateIndex
CREATE INDEX "troubleshooting_operations_action_key_created_at_idx" ON "troubleshooting_operations"("action_key", "created_at" DESC);

-- CreateIndex
CREATE INDEX "troubleshooting_operations_actor_user_id_created_at_idx" ON "troubleshooting_operations"("actor_user_id", "created_at" DESC);

-- AddForeignKey
ALTER TABLE "course_modules" ADD CONSTRAINT "course_modules_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "courses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lessons" ADD CONSTRAINT "lessons_module_id_fkey" FOREIGN KEY ("module_id") REFERENCES "course_modules"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admin_audit_logs" ADD CONSTRAINT "admin_audit_logs_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "auth_failure_logs" ADD CONSTRAINT "auth_failure_logs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "remote_config_versions" ADD CONSTRAINT "remote_config_versions_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "remote_config_versions" ADD CONSTRAINT "remote_config_versions_published_by_user_id_fkey" FOREIGN KEY ("published_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "troubleshooting_operations" ADD CONSTRAINT "troubleshooting_operations_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Seed least-privilege role permissions
INSERT INTO "role_permissions" ("role", "permission") VALUES
  ('ADMIN', 'dashboard:read'),
  ('ADMIN', 'users:read'),
  ('ADMIN', 'courses:read'),
  ('ADMIN', 'courses:write'),
  ('ADMIN', 'bookings:read'),
  ('ADMIN', 'bookings:write'),
  ('ADMIN', 'live_sessions:read'),
  ('ADMIN', 'live_sessions:write'),
  ('ADMIN', 'payments:read'),
  ('ADMIN', 'diagnostics:read'),
  ('SUPER_ADMIN', 'dashboard:read'),
  ('SUPER_ADMIN', 'users:read'),
  ('SUPER_ADMIN', 'users:suspend'),
  ('SUPER_ADMIN', 'users:revoke_sessions'),
  ('SUPER_ADMIN', 'users:manage_roles'),
  ('SUPER_ADMIN', 'courses:read'),
  ('SUPER_ADMIN', 'courses:write'),
  ('SUPER_ADMIN', 'courses:archive'),
  ('SUPER_ADMIN', 'bookings:read'),
  ('SUPER_ADMIN', 'bookings:write'),
  ('SUPER_ADMIN', 'live_sessions:read'),
  ('SUPER_ADMIN', 'live_sessions:write'),
  ('SUPER_ADMIN', 'payments:read'),
  ('SUPER_ADMIN', 'diagnostics:read'),
  ('SUPER_ADMIN', 'troubleshooting:repair'),
  ('SUPER_ADMIN', 'remote_config:read'),
  ('SUPER_ADMIN', 'remote_config:write'),
  ('SUPER_ADMIN', 'remote_config:publish'),
  ('SUPER_ADMIN', 'app_updates:write'),
  ('SUPER_ADMIN', 'audit_logs:read')
ON CONFLICT ("role", "permission") DO NOTHING;

-- Runtime role grants (non-destructive; audit logs are append-only for coach_api; courses/lessons cannot be hard-deleted by coach_api)
GRANT SELECT, INSERT, UPDATE ON TABLE "categories", "courses", "lessons" TO "coach_api";
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "course_modules" TO "coach_api";
GRANT SELECT ON TABLE "role_permissions" TO "coach_api";
GRANT SELECT, INSERT ON TABLE "admin_audit_logs", "auth_failure_logs" TO "coach_api";
GRANT SELECT, INSERT, UPDATE ON TABLE "system_operation_events", "remote_config_versions", "troubleshooting_operations" TO "coach_api";

COMMIT;
