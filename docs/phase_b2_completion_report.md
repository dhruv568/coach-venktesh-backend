# Phase B2 completion report — 2026-11-20

## Summary and Status
READY FOR PHASE B3. Phase B2 (Authentication, Session Management, User & Profile Models, and Protected Profile APIs) is 100% complete and fully verified.
- No Flutter code or configuration was modified.
- No external services (MSG91, Razorpay, Agora, S3) were integrated.
- The PostgreSQL database was not reset; migration `20261120000200_auth_and_profiles` was applied cleanly and additively.
- 22 automated tests passing (13 unit tests, 8 end-to-end HTTP tests, 1 real PostgreSQL integration test).
- Zero npm audit vulnerabilities.
- Zero ESLint errors or warnings.

---

## Implemented Architecture & Data Models

### 1. Database Schema (`prisma/schema.prisma`)
Applied additive migration `20261120000200_auth_and_profiles` using `coach_owner`:
- **`users`**: UUID primary key (`gen_random_uuid()`), unique E.164 phone `VARCHAR(20)`, `role` (`UserRole`: `USER`, `ADMIN`), `status` (`UserStatus`: `ACTIVE`, `SUSPENDED`, `DEACTIVATED`), and UTC `created_at`/`updated_at`.
- **`user_profiles`**: UUID primary key, 1-to-1 cascade relation with `users(id)`, `name` `VARCHAR(100)`, optional `email` `VARCHAR(255)`, `notifications_enabled` `BOOLEAN`, optional `bio` `VARCHAR(500)`, optional `avatar_url` `VARCHAR(500)`, and timestamps.
- **`sessions`**: UUID primary key, cascade relation with `users(id)`, unique `token_hash` `VARCHAR(64)` (SHA-256), `expires_at` (30 days default), nullable `revoked_at`, and timestamps. Indexed by `user_id` and `token_hash`.
- **`otp_challenges`**: UUID primary key, `phone` `VARCHAR(20)`, `code_hash` `VARCHAR(64)` (SHA-256), `attempts` counter, `max_attempts` (5), `resend_at` (30s cooldown), `expires_at` (5 min expiry), nullable `consumed_at`, and `metadata` JSONB. Indexed by `phone`.
- **Least-privilege permissions**: Migration granted `SELECT, INSERT, UPDATE, DELETE` to `coach_api` runtime role on the four new tables. Table creation/drop (DDL) remains strictly prohibited for `coach_api`.

### 2. Authentication & Session Security (`src/auth/`)
- **Phone Normalization** (`src/auth/utils/phone.ts`):
  - Normalizes 10-digit Indian numbers (`9876543210`) and standard E.164 formats (`+919876543210`) into valid E.164.
  - Strips whitespace, parentheses, and dashes. Rejects malformed strings with 400 Bad Request.
- **OTP Generation & Verification** (`src/auth/services/otp.service.ts`):
  - Cryptographically random 6-digit codes generated using `crypto.randomInt`.
  - Stored strictly as SHA-256 hashes (`code_hash`), never in plaintext.
  - Constant-time verification using `crypto.timingSafeEqual` against timing attacks.
  - Enforces 30-second resend cooldown (returns HTTP 429).
  - Enforces 5-minute expiration and 5-attempt limit lockout.
  - In development and test environments (`NODE_ENV !== 'production'`), returns `devOtp` for automated integration verification; omitted in production.
- **Session Management** (`src/auth/services/session.service.ts`):
  - Issues 64-character hex tokens generated from `crypto.randomBytes(32)`.
  - Database stores only the SHA-256 digest (`token_hash`).
  - Supports instant token revocation on logout (`POST /api/v1/auth/logout`) and targeted session revocation (`DELETE /api/v1/auth/sessions/:id`).
  - Validates active user status (`ACTIVE`), non-expired, and non-revoked session records.
- **Security Guards & Decorators**:
  - `AuthGuard`: Validates `Authorization: Bearer <token>`, populating `request.user` and `request.session`. Rejects with HTTP 401 Unauthorized.
  - `RolesGuard` & `@Roles(...)`: Enforces role-based access control (`USER`, `ADMIN`).
  - `@CurrentUser()`, `@CurrentSession()`, `@CurrentToken()`: Clean parameter injection for route handlers.

### 3. Protected Profile Management (`src/profile/`)
- `GET /api/v1/profile`: Returns authenticated user identity, phone, role, and profile details.
- `PATCH /api/v1/profile`: Allows updating `name`, `email`, `notificationsEnabled`, `bio`, and `avatarUrl`. Rejects unrecognized fields or invalid emails through strict NestJS `ValidationPipe`.

### 4. HTTP & CORS Hardening (`src/common/http.ts`)
- Added HTTP 401 (`'Unauthorized'`) to safe exception mapping.
- Allowed REST methods: `['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']`.
- Allowed headers: `['Content-Type', 'Authorization']`.
- Redacted request logging: never records headers, tokens, bodies, or query strings.

---

## Test Verification Summary

| Test Suite | File | Tests | Result |
|---|---|---|---|
| Phone Normalization Unit | `test/phone.spec.ts` | 4 | Passed |
| OTP & Session Security Unit | `test/otp-session.spec.ts` | 4 | Passed |
| Environment & Config Unit | `test/config.spec.ts` | 3 | Passed |
| Database Adapter Unit | `test/database.spec.ts` | 1 | Passed |
| Startup Resilience Unit | `test/startup.spec.ts` | 1 | Passed |
| Auth & Profile E2E HTTP | `test/auth-profile.e2e.ts` | 2 | Passed |
| Health & Core Security E2E | `test/health.e2e.ts` | 6 | Passed |
| Real PostgreSQL Integration | `test/database.integration.ts` | 1 | Passed |
| **Total** | | **22** | **All 22 Passed** |

- `npm run lint`: 0 errors, 0 warnings.
- `npm run build`: Success, clean ESM compilation.
- `npm audit`: 0 vulnerabilities.
- `db:status`: Up to date (2 migrations applied).
