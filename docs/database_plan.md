# PostgreSQL database plan

## Implemented foundation and Phase B1–B4 entities

### Foundation & Phase B2
- `system_metadata`: database-generated UUID primary key, unique bounded key, optional bounded value, and `created_at`/`updated_at` TIMESTAMPTZ(6).
- `users`: database-generated UUID primary key, unique normalized E.164 phone `VARCHAR(20)`, `role` (`UserRole`: `USER`, `ADMIN`), `status` (`UserStatus`: `ACTIVE`, `SUSPENDED`, `DEACTIVATED`), and timestamps.
- `user_profiles`: database-generated UUID primary key, 1-to-1 foreign key to `users(id)` ON DELETE CASCADE, `name` `VARCHAR(100)`, optional `email` `VARCHAR(255)`, `notifications_enabled` `BOOLEAN`, optional `bio` `VARCHAR(500)`, optional `avatar_url` `VARCHAR(500)`, and timestamps.
- `sessions`: database-generated UUID primary key, foreign key to `users(id)` ON DELETE CASCADE, unique `token_hash` `VARCHAR(64)` (SHA-256 of bearer token), `expires_at` TIMESTAMPTZ(6), nullable `revoked_at` TIMESTAMPTZ(6), and timestamps. Indexed by `user_id` and `token_hash`.
- `otp_challenges`: database-generated UUID primary key, normalized `phone` `VARCHAR(20)`, `code_hash` `VARCHAR(64)` (SHA-256 of salt:code), `attempts` integer with default 0, `max_attempts` integer with default 5, `resend_at` TIMESTAMPTZ(6) cooldown, `expires_at` TIMESTAMPTZ(6), nullable `consumed_at` TIMESTAMPTZ(6), nullable `metadata` JSONB, and timestamps. Indexed by `phone`.

### Phase B3: Courses & Learning
- `categories`: UUID, unique slug, name, description, `display_order`, `is_active`, timestamps.
- `courses`: UUID, foreign key to category, unique slug, title, short/full description, thumbnail reference, instructor name, `price_minor`, currency, difficulty level, `duration_seconds`, publication status (`DRAFT`, `PUBLISHED`, `ARCHIVED`), timestamps.
- `lessons`: UUID, foreign key to course, title, description, `display_order`, `duration_seconds`, optional media reference, `is_preview`, publication status, timestamps. Unique composite key `(course_id, display_order)`.
- `enrollments`: UUID, foreign keys to user and course, unique `(user_id, course_id)`, enrollment status (`ACTIVE`, `REVOKED`), access source (`FREE`, `VERIFIED_PURCHASE`, `ADMIN_GRANT`), timestamps.
- `lesson_progress`: UUID, foreign keys to user and lesson, unique `(user_id, lesson_id)`, `last_position_seconds`, completion status (`IN_PROGRESS`, `COMPLETED`), completed instant, optimistic concurrency version, timestamps.

### Phase B4: Bookings & Live Classes
- `consultation_services`: UUID primary key, title, unique slug, description, `duration_minutes`, `price_minor`, currency, `is_active`, `booking_type` (`INDIVIDUAL_SESSION`, `GROUP_CONSULTATION`), timestamps.
- `availability_rules`: UUID primary key, nullable foreign key to consultation service (null = provider default), `day_of_week` (0-6), `start_time` ("09:00"), `end_time` ("18:00"), `slot_duration_minutes`, `is_active`, `timezone` ('Asia/Kolkata'), timestamps.
- `availability_overrides`: UUID primary key, nullable foreign key to consultation service, `override_date`, `is_unavailable`, optional time bounds, reason, timestamps.
- `bookings`: UUID primary key, foreign key to user, foreign key to consultation service, `start_at`, `end_at`, `status` (`PENDING_PAYMENT`, `CONFIRMED`, `CANCELLED`, `COMPLETED`, `EXPIRED`), `payment_status` (`NOT_REQUIRED`, `PENDING`, `PAID`, `REFUNDED`, `FAILED`), `price_minor_snapshot`, currency, optional `expires_at`, cancellation reason, cancelled instant, optional `rescheduled_from_id`, optional client notes, unique `idempotency_key`, timestamps.
- `live_sessions`: UUID primary key, title, unique slug, description, instructor name, `start_at`, `end_at`, `duration_minutes`, `capacity`, `access_type` (`FREE`, `ENROLLMENT_RESTRICTED`, `PAID`), `session_status` (`SCHEDULED`, `LIVE`, `COMPLETED`, `CANCELLED`), `publication_status` (`DRAFT`, `PUBLISHED`, `ARCHIVED`), sensitive `media_provider`, sensitive `external_session_reference`, optional foreign key to course, `price_minor`, currency, timestamps.
- `live_session_registrations`: UUID primary key, foreign keys to user and live session, unique composite key `(user_id, session_id)`, `status` (`REGISTERED`, `CANCELLED`), `reminder_enabled`, registered instant, cancelled instant, timestamps.
- `reminder_preferences`: UUID primary key, foreign key to user, `entity_type` (`BOOKING`, `LIVE_SESSION`), `entity_id` UUID, `minutes_before`, `channel` (`IN_APP`, `PUSH`, `EMAIL`, `SMS`, `WHATSAPP`), `is_enabled`, `scheduled_for` TIMESTAMPTZ, `status` (`PENDING`, `DISMISSED`, `CANCELLED`, `PROCESSED`), timestamps.

## Migration History

Prisma tracks migrations in `_prisma_migrations`:
1. `20261120000100_foundation`: `system_metadata`
2. `20261120000200_auth_and_profiles`: `users`, `user_profiles`, `sessions`, `otp_challenges`
3. `20261121000100_courses_learning`: `categories`, `courses`, `lessons`, `enrollments`, `lesson_progress`
4. `20261121000200_bookings_and_live`: `consultation_services`, `availability_rules`, `availability_overrides`, `bookings`, `live_sessions`, `live_session_registrations`, `reminder_preferences`

Use `migrate deploy` with the dedicated owner role (`coach_owner`), never reset or db push against an existing database. The runtime role (`coach_api`) has SELECT on catalogue tables and SELECT, INSERT, UPDATE, DELETE on application tables. It cannot perform DDL (CREATE/ALTER/DROP TABLE).

## Planned Entities — Future Phase (Phase B5: Payments)

| Entity | Relationships and constraints to design in Phase B5 |
|---|---|
| Order / OrderItem | User ownership; immutable item/price/tax snapshots and currency; server-calculated total; unique idempotency key. References course, consultation, or live session intent. |
| Payment | Belongs to order; unique gateway transaction/reference (Razorpay order/payment ID); status, amount/currency, verified webhook history. Never store card/CVV/UPI PIN. |
