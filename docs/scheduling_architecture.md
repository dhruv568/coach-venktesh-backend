# Scheduling & Booking Architecture (Phase B4)

## 1. Architectural Goals

Phase B4 establishes the authoritative backend scheduling and live session domain for the Coach Dr. Venktesh application. It guarantees:
1. **Concurrency Safety & Double-Booking Prevention**: Zero overlapping active bookings under high concurrency without requiring elevated database superuser privileges.
2. **Authoritative Server Pricing**: Client price parameters are never accepted; prices are snapshotted server-side.
3. **Timezone Determinism**: Business working hours, overrides, and calendar slots operate in `Asia/Kolkata` (UTC+05:30) while persistence strictly uses UTC instants (`TIMESTAMPTZ(6)`).
4. **Decoupled Video & Media Boundaries**: High-capacity video delivery is architecturally decoupled from API management. Internal streaming references remain concealed.
5. **Provider-Independent Reminder Foundation**: Lifecycle-aware reminder scheduling that automatically cleans up obsolete jobs upon cancellation or rescheduling.

---

## 2. Database Models & Schema Design

```
+-----------------------------------+
|       consultation_services       |
+-----------------------------------+
| id: UUID                          |
| title: VARCHAR(200)               |
| slug: VARCHAR(220) UNIQUE         |
| duration_minutes: INTEGER         |
| price_minor: INTEGER (paise)      |
| is_active: BOOLEAN                |
| booking_type: BookingType         |
+-----------------------------------+
         |                  |
         | 1:N              | 1:N
         v                  v
+------------------+   +----------------------+
|availability_rules|   |availability_overrides|
+------------------+   +----------------------+
| day_of_week (0-6)|   | override_date (DATE) |
| start_time (09:00|   | is_unavailable (BOOL)|
| end_time (18:00) |   | reason (VARCHAR)     |
| timezone         |   +----------------------+
+------------------+

+-------------------------------------+
|              bookings               |
+-------------------------------------+
| id: UUID                            |
| user_id: UUID (FK -> users)         |
| consultation_service_id: UUID (FK)  |
| start_at: TIMESTAMPTZ(6)            |
| end_at: TIMESTAMPTZ(6)              |
| status: BookingStatus               |
| payment_status: BookingPaymentStatus|
| price_minor_snapshot: INTEGER       |
| expires_at: TIMESTAMPTZ(6)?         |
| cancellation_reason: VARCHAR?       |
| cancelled_at: TIMESTAMPTZ(6)?       |
| idempotency_key: VARCHAR UNIQUE?    |
+-------------------------------------+

+-------------------------------------+
|            live_sessions            |
+-------------------------------------+
| id: UUID                            |
| title, slug, description            |
| instructor_name: VARCHAR(100)       |
| start_at, end_at: TIMESTAMPTZ(6)    |
| capacity: INTEGER (default 100)     |
| access_type: LiveSessionAccessType  |
| session_status: LiveSessionStatus   |
| publication_status: PubStatus       |
| media_provider: VARCHAR (private)   |
| external_session_ref: VARCHAR (priv)|
+-------------------------------------+
         | 1:N
         v
+-------------------------------------+
|     live_session_registrations      |
+-------------------------------------+
| id: UUID                            |
| user_id: UUID (FK -> users)         |
| session_id: UUID (FK -> live_sess)  |
| status: RegistrationStatus          |
| reminder_enabled: BOOLEAN           |
+-------------------------------------+

+-------------------------------------+
|        reminder_preferences         |
+-------------------------------------+
| id: UUID                            |
| user_id: UUID (FK -> users)         |
| entity_type: BOOKING | LIVE_SESSION |
| entity_id: UUID                     |
| minutes_before: INTEGER             |
| scheduled_for: TIMESTAMPTZ(6)       |
| status: PENDING | CANCELLED | ...   |
+-------------------------------------+
```

---

## 3. Concurrency & Conflict Prevention Strategy

### The Privilege Challenge
Standard PostgreSQL exclusion constraints using `tstzrange` with the `&&` overlap operator require the `btree_gist` extension (`CREATE EXTENSION btree_gist`). In production and restricted cloud environments (as well as the project's dedicated `coach_owner` and `coach_api` roles), `rolsuper` is false, blocking unprivileged extension installation.

### Two-Tier Concurrency Architecture
To guarantee 100% collision immunity without elevated superuser privileges, Phase B4 employs a two-tier serialized locking model:

1. **Transaction-Level Advisory Locks (`pg_advisory_xact_lock`)**:
   - Inside an interactive Prisma transaction, an advisory lock is obtained on a deterministic 64-bit integer hash:
     ```sql
     SELECT pg_advisory_xact_lock(hashtext('booking_schedule_lock'));
     ```
   - Because the lock is transaction-scoped, it automatically releases upon commit or rollback.
   - Any concurrent request attempting to book or reschedule in the same window waits on the lock.
2. **Row-Level Overlap Verification (`FOR UPDATE`)**:
   - Under the advisory lock, the transaction performs an active collision query:
     ```sql
     SELECT id FROM bookings
     WHERE status IN ('CONFIRMED', 'PENDING_PAYMENT')
       AND (status != 'PENDING_PAYMENT' OR expires_at > NOW())
       AND start_at < $new_end_at
       AND end_at > $new_start_at
     FOR UPDATE
     ```
   - If any active, unexpired record exists, the transaction aborts with a `409 ConflictException`.
3. **Capacity Enforcement for Live Sessions**:
   - For live class registrations, an advisory lock is keyed on the session ID:
     ```sql
     SELECT pg_advisory_xact_lock(hashtext('live_session_register_' || $sessionId));
     ```
   - The registered count is evaluated under the lock. If count >= capacity, a `409 ConflictException` is returned.

### Verification Under High Concurrency
Automated tests execute 5 simultaneous booking requests for the identical slot using `Promise.all()`. The test asserts that exactly 1 request receives `201 Created` and all other 4 requests receive `409 Conflict`.

---

## 4. Timezone Architecture & Working Hours Engine

### Business Calendar vs Instant Storage
- **Display & Business Rules**: Configured with `Asia/Kolkata` (+05:30, 330 minutes). Indian Standard Time does not observe Daylight Saving Time, eliminating leap-hour edge cases.
- **Persistence**: All instants are persisted as `TIMESTAMPTZ(6)` in UTC.
- **Conversion Math**:
  ```typescript
  // UTC Date -> Kolkata Calendar Parts
  const kolkataDate = new Date(utcDate.getTime() + 330 * 60 * 1000);
  const year = kolkataDate.getUTCFullYear();
  const month = kolkataDate.getUTCMonth();
  const day = kolkataDate.getUTCDate();
  const dayOfWeek = kolkataDate.getUTCDay();

  // Kolkata Calendar Date + "HH:mm" -> UTC Date Instant
  const utcMillis = Date.UTC(year, month, day, hours, minutes) - 330 * 60 * 1000;
  return new Date(utcMillis);
  ```

### Slot Generation Pipeline
1. Validates `from` and `to` bounds (max query window 62 days).
2. Computes the minimum lead cutoff: `now + 2 hours`.
3. Fetches service-specific and global `availability_rules` and date-specific `availability_overrides`.
4. Fetches active bookings (`CONFIRMED` or unexpired `PENDING_PAYMENT`).
5. Steps through each calendar day, generating candidate slots based on `durationMinutes`.
6. Filters candidate slots against working hours, holiday overrides, lead time bounds, and active bookings.
7. Emits UTC ISO 8601 timestamps.

---

## 5. Booking & Payment Lifecycle

### Booking States
- `PENDING_PAYMENT`: Initial state for paid bookings (`priceMinor > 0`). Holds the slot for a configurable 15-minute reservation window (`expires_at = now + 15 min`).
- `CONFIRMED`: Finalized appointment. Free bookings (`priceMinor == 0`) transition immediately to `CONFIRMED`.
- `CANCELLED`: Appointment cancelled by user or coach. The slot is freed immediately.
- `COMPLETED`: Appointment has concluded.
- `EXPIRED`: Unpaid reservation whose 15-minute window elapsed without verified payment. Expired slots are ignored by collision checks and available for new bookings.

### Payment States
- `NOT_REQUIRED`: Free service.
- `PENDING`: Awaiting payment confirmation.
- `PAID`: Payment verified by backend order/webhook verification (Phase B5 boundary).
- `REFUNDED`: Refund processed by payment boundary.
- `FAILED`: Payment attempt failed.

### Idempotency
Clients may pass a unique `idempotencyKey` in the booking creation body. If a duplicate submission is received with the same key, the service idempotently returns the existing booking rather than creating a duplicate or throwing an error.

---

## 6. Live Class Access Rules & Video Boundary

### Access Control Matrix
| Access Type | Requirements | Behavior |
|---|---|---|
| `FREE` | Authenticated user | Immediate registration |
| `ENROLLMENT_RESTRICTED` | Active course enrollment (`enrollments.enrollment_status = 'ACTIVE'`) | Verified against database; 403 Forbidden if not enrolled |
| `PAID` | Verified payment order | Returns 403 Forbidden pending Phase B5 payment gateway integration |

### Sensitive Data Redaction
Internal stream infrastructure references (`mediaProvider`, `externalSessionReference`, stream keys) are strictly concealed from API responses. Joining a live session remains disabled until real streaming provider integration exists.

---

## 7. Reminder Foundation

The `reminder_preferences` model establishes a provider-independent scheduling foundation:
- Scheduled for `startAt - minutesBefore` (default 60 minutes).
- When a booking or registration is cancelled, associated reminders are transitioned to `CANCELLED`.
- When an appointment is rescheduled, reminder schedules are recalculated to match the new start time.
- No third-party notification providers (SMS, WhatsApp, FCM) are invoked in Phase B4.
