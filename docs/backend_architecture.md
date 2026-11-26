# Backend architecture and security assumptions

## Scope and context

The Flutter `project_context_handoff.md`, `phase_a_completion_report.md`, and `phase_a_audit.md` were read. All were present. Existing domain/repository contracts for authentication/accounts, courses/lessons/progress, consultations/bookings, live sessions/schedules, profiles, media and payments were inspected. Flutter has only local demo identity and sample prices; neither is trusted by this backend. No Flutter file is changed.

## Module layout

- `src/main.ts`: sanitized startup boundary, listener and lifecycle setup.
- `src/app.module.ts`: validated global environment configuration, HealthModule, AuthModule, and ProfileModule.
- `src/config/environment.ts`: class-transformer/class-validator checks with safe key-only errors and explicit production rules.
- `src/common/http.ts`: prefix, Helmet, restricted CORS, global validation, safe errors and allowlist request logging. Supports standard REST methods (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS`) and `Authorization` header.
- `src/database`: Prisma driver adapter lifecycle, bounded connection/query waits, connection pool and safe connectivity probe.
- `src/health`: GET `/api/v1/health`, 200/503 and no-store response.
- `src/auth`: server-controlled OTP generation, constant-time verification, session lifecycle and bearer token guards.
  - `POST /api/v1/auth/request-otp`: phone normalization, 30s resend cooldown, 5-minute expiry, SHA-256 hashed code.
  - `POST /api/v1/auth/verify-otp`: max 5 attempts lockout, constant-time `timingSafeEqual` comparison, user provisioning, active session issuance.
  - `POST /api/v1/auth/logout`: bearer token revocation.
  - `GET /api/v1/auth/sessions`: authenticated session enumeration.
  - `DELETE /api/v1/auth/sessions/:id`: targeted session revocation.
- `src/profile`: protected profile access and updates.
  - `GET /api/v1/profile`: authenticated user profile retrieval.
  - `PATCH /api/v1/profile`: safe profile updates (name, notifications, email, bio).
- `prisma`: configuration, migrations (`foundation`, `auth_and_profiles`), and models (`SystemMetadata`, `User`, `UserProfile`, `Session`, `OtpChallenge`).
- `test`: Node test runner, Nest testing module, Supertest HTTP verification, phone/OTP unit tests, and real database integration commands.

Strict TypeScript compiles ESM with NodeNext resolution and explicit `.js` imports. Nest decorators emit dependency metadata. No global CLI or unnecessary scaffolding framework is installed. `package-lock.json` makes dependency resolution reproducible.

## Future feature boundaries — not implemented (Phases B3–B5)

- Courses/enrollments/progress: backend-owned catalogue/entitlements and validated progress; no automatic import of device demo enrollment.
- Bookings: authoritative availability, concurrency-safe reservation, idempotency and cancellation policy.
- Live: authorized join information and real session status; no fake rooms or attendance.
- Payments: server-priced orders, hosted gateway checkout and verified webhooks before entitlements; client success and sample INR amounts are untrusted.

No modules, controllers or stub login endpoints for these future features are created in Phase B2. External SMS gateways (MSG91), payment gateways (Razorpay), and media providers remain strictly unintegrated in this phase.

## Dependency security note
Prisma tooling currently pins an affected Effect version. package.json overrides effect to 3.22.1 for [GHSA-7589-6fvf-x4pw](https://github.com/advisories/GHSA-7589-6fvf-x4pw). Generation, migrations, build and all tests pass with that same-major patch; npm audit reports zero vulnerabilities. Retain the override until Prisma's dependency is patched upstream.
