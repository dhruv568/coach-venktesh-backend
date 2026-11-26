BEGIN;

-- CreateEnum
CREATE TYPE "BookingType" AS ENUM ('INDIVIDUAL_SESSION', 'GROUP_CONSULTATION');

-- CreateEnum
CREATE TYPE "BookingStatus" AS ENUM ('PENDING_PAYMENT', 'CONFIRMED', 'CANCELLED', 'COMPLETED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "BookingPaymentStatus" AS ENUM ('NOT_REQUIRED', 'PENDING', 'PAID', 'REFUNDED', 'FAILED');

-- CreateEnum
CREATE TYPE "LiveSessionAccessType" AS ENUM ('FREE', 'ENROLLMENT_RESTRICTED', 'PAID');

-- CreateEnum
CREATE TYPE "LiveSessionStatus" AS ENUM ('SCHEDULED', 'LIVE', 'COMPLETED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "RegistrationStatus" AS ENUM ('REGISTERED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "ReminderEntityType" AS ENUM ('BOOKING', 'LIVE_SESSION');

-- CreateEnum
CREATE TYPE "ReminderChannel" AS ENUM ('IN_APP', 'PUSH', 'EMAIL', 'SMS', 'WHATSAPP');

-- CreateEnum
CREATE TYPE "ReminderStatus" AS ENUM ('PENDING', 'DISMISSED', 'CANCELLED', 'PROCESSED');

-- CreateTable consultation_services
CREATE TABLE "consultation_services" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "title" VARCHAR(200) NOT NULL,
    "slug" VARCHAR(220) NOT NULL,
    "description" TEXT NOT NULL,
    "duration_minutes" INTEGER NOT NULL,
    "price_minor" INTEGER NOT NULL,
    "currency" VARCHAR(3) NOT NULL DEFAULT 'INR',
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "booking_type" "BookingType" NOT NULL DEFAULT 'INDIVIDUAL_SESSION',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "consultation_services_pkey" PRIMARY KEY ("id")
);

-- CreateTable availability_rules
CREATE TABLE "availability_rules" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "service_id" UUID,
    "day_of_week" INTEGER NOT NULL,
    "start_time" VARCHAR(5) NOT NULL,
    "end_time" VARCHAR(5) NOT NULL,
    "slot_duration_minutes" INTEGER NOT NULL DEFAULT 60,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "timezone" VARCHAR(50) NOT NULL DEFAULT 'Asia/Kolkata',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "availability_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable availability_overrides
CREATE TABLE "availability_overrides" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "service_id" UUID,
    "override_date" DATE NOT NULL,
    "is_unavailable" BOOLEAN NOT NULL DEFAULT true,
    "start_time" VARCHAR(5),
    "end_time" VARCHAR(5),
    "reason" VARCHAR(255),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "availability_overrides_pkey" PRIMARY KEY ("id")
);

-- CreateTable bookings
CREATE TABLE "bookings" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "user_id" UUID NOT NULL,
    "consultation_service_id" UUID NOT NULL,
    "start_at" TIMESTAMPTZ(6) NOT NULL,
    "end_at" TIMESTAMPTZ(6) NOT NULL,
    "status" "BookingStatus" NOT NULL DEFAULT 'CONFIRMED',
    "payment_status" "BookingPaymentStatus" NOT NULL DEFAULT 'NOT_REQUIRED',
    "price_minor_snapshot" INTEGER NOT NULL,
    "currency" VARCHAR(3) NOT NULL DEFAULT 'INR',
    "expires_at" TIMESTAMPTZ(6),
    "cancellation_reason" VARCHAR(500),
    "cancelled_at" TIMESTAMPTZ(6),
    "rescheduled_from_id" UUID,
    "client_notes" VARCHAR(1000),
    "idempotency_key" VARCHAR(128),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bookings_pkey" PRIMARY KEY ("id")
);

-- CreateTable live_sessions
CREATE TABLE "live_sessions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "title" VARCHAR(200) NOT NULL,
    "slug" VARCHAR(220) NOT NULL,
    "description" TEXT NOT NULL,
    "instructor_name" VARCHAR(100) NOT NULL,
    "start_at" TIMESTAMPTZ(6) NOT NULL,
    "end_at" TIMESTAMPTZ(6) NOT NULL,
    "duration_minutes" INTEGER NOT NULL,
    "capacity" INTEGER NOT NULL DEFAULT 100,
    "access_type" "LiveSessionAccessType" NOT NULL DEFAULT 'FREE',
    "session_status" "LiveSessionStatus" NOT NULL DEFAULT 'SCHEDULED',
    "publication_status" "PublicationStatus" NOT NULL DEFAULT 'DRAFT',
    "media_provider" VARCHAR(100),
    "external_session_reference" VARCHAR(500),
    "course_id" UUID,
    "price_minor" INTEGER NOT NULL DEFAULT 0,
    "currency" VARCHAR(3) NOT NULL DEFAULT 'INR',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "live_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable live_session_registrations
CREATE TABLE "live_session_registrations" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "user_id" UUID NOT NULL,
    "session_id" UUID NOT NULL,
    "status" "RegistrationStatus" NOT NULL DEFAULT 'REGISTERED',
    "reminder_enabled" BOOLEAN NOT NULL DEFAULT true,
    "registered_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cancelled_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "live_session_registrations_pkey" PRIMARY KEY ("id")
);

-- CreateTable reminder_preferences
CREATE TABLE "reminder_preferences" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "user_id" UUID NOT NULL,
    "entity_type" "ReminderEntityType" NOT NULL,
    "entity_id" UUID NOT NULL,
    "minutes_before" INTEGER NOT NULL DEFAULT 60,
    "channel" "ReminderChannel" NOT NULL DEFAULT 'IN_APP',
    "is_enabled" BOOLEAN NOT NULL DEFAULT true,
    "scheduled_for" TIMESTAMPTZ(6) NOT NULL,
    "status" "ReminderStatus" NOT NULL DEFAULT 'PENDING',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "reminder_preferences_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "consultation_services_slug_key" ON "consultation_services"("slug");
CREATE INDEX "consultation_services_is_active_id_idx" ON "consultation_services"("is_active", "id");

CREATE INDEX "availability_rules_service_id_day_of_week_is_active_idx" ON "availability_rules"("service_id", "day_of_week", "is_active");
CREATE INDEX "availability_overrides_service_id_override_date_idx" ON "availability_overrides"("service_id", "override_date");

CREATE UNIQUE INDEX "bookings_idempotency_key_key" ON "bookings"("idempotency_key");
CREATE INDEX "bookings_user_id_status_start_at_idx" ON "bookings"("user_id", "status", "start_at");
CREATE INDEX "bookings_consultation_service_id_status_start_at_end_at_idx" ON "bookings"("consultation_service_id", "status", "start_at", "end_at");
CREATE INDEX "bookings_status_start_at_end_at_idx" ON "bookings"("status", "start_at", "end_at");

CREATE UNIQUE INDEX "live_sessions_slug_key" ON "live_sessions"("slug");
CREATE INDEX "live_sessions_publication_status_session_status_start_at_idx" ON "live_sessions"("publication_status", "session_status", "start_at");
CREATE INDEX "live_sessions_course_id_idx" ON "live_sessions"("course_id");

CREATE UNIQUE INDEX "live_session_registrations_user_id_session_id_key" ON "live_session_registrations"("user_id", "session_id");
CREATE INDEX "live_session_registrations_user_id_status_registered_at_idx" ON "live_session_registrations"("user_id", "status", "registered_at");
CREATE INDEX "live_session_registrations_session_id_status_idx" ON "live_session_registrations"("session_id", "status");

CREATE INDEX "reminder_preferences_user_id_entity_type_entity_id_idx" ON "reminder_preferences"("user_id", "entity_type", "entity_id");
CREATE INDEX "reminder_preferences_status_scheduled_for_idx" ON "reminder_preferences"("status", "scheduled_for");

-- AddForeignKey
ALTER TABLE "availability_rules" ADD CONSTRAINT "availability_rules_service_id_fkey" FOREIGN KEY ("service_id") REFERENCES "consultation_services"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "availability_overrides" ADD CONSTRAINT "availability_overrides_service_id_fkey" FOREIGN KEY ("service_id") REFERENCES "consultation_services"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "bookings" ADD CONSTRAINT "bookings_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "bookings" ADD CONSTRAINT "bookings_consultation_service_id_fkey" FOREIGN KEY ("consultation_service_id") REFERENCES "consultation_services"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "live_sessions" ADD CONSTRAINT "live_sessions_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "courses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "live_session_registrations" ADD CONSTRAINT "live_session_registrations_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "live_session_registrations" ADD CONSTRAINT "live_session_registrations_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "live_sessions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "reminder_preferences" ADD CONSTRAINT "reminder_preferences_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Constraints
ALTER TABLE consultation_services ADD CONSTRAINT consultation_services_values_valid CHECK (price_minor >= 0 AND duration_minutes > 0 AND currency ~ '^[A-Z]{3}$');
ALTER TABLE availability_rules ADD CONSTRAINT availability_rules_values_valid CHECK (day_of_week >= 0 AND day_of_week <= 6 AND slot_duration_minutes > 0);
ALTER TABLE bookings ADD CONSTRAINT bookings_values_valid CHECK (price_minor_snapshot >= 0 AND end_at > start_at AND currency ~ '^[A-Z]{3}$');
ALTER TABLE live_sessions ADD CONSTRAINT live_sessions_values_valid CHECK (price_minor >= 0 AND duration_minutes > 0 AND capacity > 0 AND end_at > start_at AND currency ~ '^[A-Z]{3}$');
ALTER TABLE reminder_preferences ADD CONSTRAINT reminder_preferences_values_valid CHECK (minutes_before >= 0);

-- Permissions for runtime role
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "consultation_services", "availability_rules", "availability_overrides", "bookings", "live_sessions", "live_session_registrations", "reminder_preferences" TO "coach_api";

COMMIT;
