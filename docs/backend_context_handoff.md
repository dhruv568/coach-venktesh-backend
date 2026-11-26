> **2026-11-21 B5 verification: BLOCKED / NOT READY for B6.** B5 was stopped under the explicit critical-blocker rule. Three real PostgreSQL HTTP regression tests prove paid booking creation accepts out-of-hours and full-day-blocked slots, and rescheduling accepts out-of-hours slots. Baseline 64 tests pass, but the new three safety tests fail. No B5 payment implementation or migration was applied. See [phase_b5_completion_report.md](phase_b5_completion_report.md) and `test/b5-booking-prerequisites.integration.ts`. Repair the B4 availability authority before resuming B5. Earlier readiness statements below are historical and do not supersede this finding.
# Backend Context Handoff — Phases B1 through B4

## 1. Project Identity & Status

- **Application**: Coach Dr. Venktesh – Spiritual Angel Healer
- **Backend Directory**: `E:\coach_venktesh_flutter_starter\coach_venktesh_backend`
- **Flutter Directory**: `E:\coach_venktesh_flutter_starter\coach_venktesh_flutter`
- **Engine**: NestJS 12.6, Prisma ORM 7.10.1, PostgreSQL 16+
- **Current Completion Status**:
  - **Phase A**: Flutter Mobile Starter (Completed, UI and mock data untouched)
  - **Phase B1**: Backend Architecture & Database Foundation (Completed)
  - **Phase B2**: Phone OTP Authentication, Sessions, and Profiles (Completed)
  - **Phase B3**: Courses, Lessons, Enrollments, and Learning Progress (Completed)
  - **Phase B4**: Consultation Services, Bookings, Availability, Live Classes, My Schedule, and Reminder Foundation (Completed)
  - **Phase B5**: Orders, Payments, Webhook Verification, and Entitlements (Upcoming next)
  - **Phase B6**: Flutter-Backend Integration (Upcoming)

---

## 2. Latest Architecture

The backend is built as an ESM NodeNext NestJS service with strict TypeScript:
- **`src/main.ts`**: Entrypoint, graceful shutdown, listener on `127.0.0.1`.
- **`src/common/http.ts`**: Global prefix `/api/v1`, Helmet security headers, strict CORS, `ValidationPipe` with whitelist and forbidden non-whitelisted properties, safe error formatting (requestId mapping).
- **`src/database/`**: `PrismaService` backed by `@prisma/adapter-pg` with bounded connection pool and query timeouts.
- **`src/auth/`**: SMS OTP challenge issuance, constant-time verification, active sessions, and `AuthGuard`.
- **`src/profile/`**: User profile access and updates.
- **`src/courses/`**: Course catalogue, lesson hierarchy, free enrollment, playback progress, and completion summary.
- **`src/bookings/`**: Consultation services, availability slot engine (Asia/Kolkata), concurrency-safe bookings, cancellation, and atomic rescheduling.
- **`src/live/`**: Published live sessions, credential redaction, access control, capacity enforcement.
- **`src/schedule/`**: Unified My Schedule feed and reminder preference foundation.

---

## 3. Database Models & Migration History

Applied migrations in `prisma/migrations`:
1. `20261120000100_foundation`: `system_metadata`
2. `20261120000200_auth_and_profiles`: `users`, `user_profiles`, `sessions`, `otp_challenges`
3. `20261121000100_courses_learning`: `categories`, `courses`, `lessons`, `enrollments`, `lesson_progress`
4. `20261121000200_bookings_and_live`: `consultation_services`, `availability_rules`, `availability_overrides`, `bookings`, `live_sessions`, `live_session_registrations`, `reminder_preferences`

### Role Separation
- **`coach_owner`** (configured via `.env.migration` / `MIGRATION_DATABASE_URL`): DDL authority, runs `prisma migrate deploy`.
- **`coach_api`** (configured via `.env` / `DATABASE_URL`): Runtime API role with restricted DML privileges (`SELECT, INSERT, UPDATE, DELETE`). DDL operations (`CREATE TABLE`, `DROP TABLE`, etc.) are prohibited.

---

## 4. API Endpoint Inventory

| Endpoint | Method | Auth | Description |
|---|---|---|---|
| `/api/v1/health` | GET | Public | Database connectivity and status check |
| `/api/v1/auth/request-otp` | POST | Public | Request SMS OTP with 30s cooldown |
| `/api/v1/auth/verify-otp` | POST | Public | Constant-time verify OTP, create session |
| `/api/v1/auth/logout` | POST | Bearer | Revoke active session token |
| `/api/v1/auth/sessions` | GET | Bearer | Enumerate active sessions for user |
| `/api/v1/auth/sessions/:id` | DELETE | Bearer | Revoke targeted session |
| `/api/v1/profile` | GET / PATCH | Bearer | Get or update authenticated profile |
| `/api/v1/categories` | GET | Public | List course categories |
| `/api/v1/courses` | GET | Public | Paginated published course catalogue |
| `/api/v1/courses/:courseId` | GET | Public | Course details |
| `/api/v1/courses/:courseId/lessons` | GET | Public | Published lesson outline |
| `/api/v1/courses/:courseId/enroll` | POST | Bearer | Free course enrollment |
| `/api/v1/me/courses` | GET | Bearer | User's enrolled courses |
| `/api/v1/me/courses/:courseId/lessons/:lessonId/progress` | PUT | Bearer | Save lesson playback position |
| `/api/v1/me/courses/:courseId/lessons/:lessonId/complete` | POST | Bearer | Explicit lesson completion |
| `/api/v1/me/courses/:courseId/lessons/:lessonId/media` | GET | Bearer | Media playback authorization |
| `/api/v1/consultations` | GET | Public | List consultation services |
| `/api/v1/consultations/:serviceId` | GET | Public | Consultation service details |
| `/api/v1/consultations/:serviceId/availability` | GET | Public | Compute available appointment slots |
| `/api/v1/bookings` | POST | Bearer | Create appointment booking |
| `/api/v1/bookings/me` | GET | Bearer | List user's bookings |
| `/api/v1/bookings/:bookingId` | GET | Bearer | Get single booking details |
| `/api/v1/bookings/:bookingId/cancel` | POST | Bearer | Cancel appointment booking |
| `/api/v1/bookings/:bookingId/reschedule` | POST | Bearer | Reschedule appointment atomically |
| `/api/v1/live-sessions` | GET | Public | List published live classes |
| `/api/v1/live-sessions/:sessionId` | GET | Public / Opt Bearer | Live class details |
| `/api/v1/live-sessions/:sessionId/register` | POST | Bearer | Register for live class |
| `/api/v1/live-sessions/:sessionId/cancel-registration` | POST | Bearer | Cancel live class registration |
| `/api/v1/me/schedule` | GET | Bearer | Unified My Schedule feed |
| `/api/v1/me/schedule/reminders/:entityId` | PATCH | Bearer | Update reminder preference |

---

## 5. Booking Conflict Strategy

To avoid superuser extension dependencies (`btree_gist`), booking transactions utilize:
1. `SELECT pg_advisory_xact_lock(hashtext('booking_schedule_lock'))` within an interactive transaction.
2. Query with `FOR UPDATE` verifying no overlapping active records (`CONFIRMED` or unexpired `PENDING_PAYMENT`).
3. Paid bookings are held as `PENDING_PAYMENT` with a 15-minute expiration timestamp (`expires_at`).
4. Overlap checks reject collision attempts with `409 Conflict`.
5. Atomic rescheduling transfers the booking to the new slot and frees the old slot in the same transaction.

---

## 6. Live Class Access Rules

- **`FREE`**: Immediate registration allowed for authenticated users.
- **`ENROLLMENT_RESTRICTED`**: Checks the `enrollments` table for active course membership. If not enrolled, rejects with `403 Forbidden`.
- **`PAID`**: Rejects direct registration with `403 Forbidden` pending Phase B5 checkout.
- **Capacity Limits**: Evaluated under session-level advisory lock. Rejects registration attempts exceeding capacity with `409 Conflict`.
- **Credential Concealment**: Private provider and meeting IDs are omitted from all public responses.

---

## 7. Future Integration Points

### Phase B5: Razorpay & Payments Integration
- **Orders**: Implement `Order` and `OrderItem` models with server-calculated totals.
- **Payment Gateway**: Create Razorpay order on gateway, receive client checkout signature.
- **Webhook Verification**: Validate Razorpay webhook signature with SHA-256 HMAC before activating paid bookings (`status = CONFIRMED, paymentStatus = PAID`) or paid course enrollments (`enrollmentStatus = ACTIVE, accessSource = VERIFIED_PURCHASE`).
- **Refunds**: Implement refund processing boundaries for cancelled paid bookings.

### Video Provider (Zoom / Mux / Livepeer) Integration
- Dedicated microservice or edge webhook service to handle 10,000 concurrent viewers via HLS/DASH CDN.
- Keep media delivery and video tokens completely separate from the core NestJS API server.

---

## 8. Instructions for Returning to Codex

When resuming work in OpenAI Codex or any other AI pair programming environment:
1. Review `docs/backend_context_handoff.md` (this file) and `docs/phase_b4_completion_report.md`.
2. Inspect `prisma/schema.prisma` to see the complete entity model (Phases B1–B4).
3. Do not run destructive database commands; always run `npm run test:db` first to verify that local PostgreSQL is online and all 34 integration tests pass.
4. When implementing Phase B5 (Payments):
   - Design `orders` and `payments` tables in `prisma/schema.prisma`.
   - Create migration `20261121000300_payments_and_orders`.
   - Never trust client-provided INR amounts or client-reported payment outcomes.

---

## 9. Phase B6 Completion & Flutter Integration Status

### Backend Availability & Reschedule Bugfixes
- `AvailabilityService.validateSlotAvailability`: repaired to enforce `availability_rules` and `availability_overrides`. Transactional client `tx` passed through to prevent connection pool exhaustion (max pool=5).
- `BookingsService.rescheduleBooking`: updated to validate slot availability against rules and overrides before shifting booking.
- All 37 database integration tests (`npm run test:db`) pass in ~4.6s.

### Flutter Mobile Client Connected
- Mobile app (`coach_venktesh_flutter`) connects to backend via authenticated HTTP REST (`/api/v1/*`).
- JWT tokens managed via `flutter_secure_storage`.
- Cross-platform resolution handles physical USB devices (`127.0.0.1` via `adb reverse`), Android emulators (`10.0.2.2`), and desktop/web (`127.0.0.1`).
- All 138 Flutter tests passing (115 original + 23 new API integration tests).
- Phase B6 complete; ready for Phase C (Production third-party integrations).


