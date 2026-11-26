# Coach Dr.Venktesh backend — Phase B3

NestJS/PostgreSQL backend with complete Phase B2 Authentication, Session Management, User & Profile Models, and Protected Profile APIs. The Flutter app remains a disconnected local demo. Phase B3 adds published catalogue, free enrollment and account-specific learning/progress APIs. No payment processing, booking, live-meeting or video-hosting APIs exist.

## Requirements

- Node.js 24 LTS (>=24.11, <25), npm, PostgreSQL 18.
- Windows PowerShell or an equivalent terminal. No global Nest CLI is required.
- An isolated development database; never point these commands at an unrelated database.

## Install and configure

```powershell
Set-Location E:\coach_venktesh_flutter_starter\coach_venktesh_backend
npm install
Copy-Item .env.example .env # only if .env does not already exist
```

Populate `.env` locally with `NODE_ENV`, `PORT`, `DATABASE_URL`, and exact `CORS_ALLOWED_ORIGINS`. An empty CORS list denies browser cross-origin access; native clients and localhost tools can still call the API. `BIND_HOST` defaults to `127.0.0.1`.

`DATABASE_URL` must contain a PostgreSQL database and nonempty role credentials. Keep the API role separate from the schema-owner migration role. This machine's approved setup stores generated API credentials in ignored `.env` and the owner URL in ignored `.env.migration`, both restricted to the current Windows user. Never print these files into logs or commit them.

Production ignores `.env` files and requires environment-injected configuration, explicit HTTPS CORS origins, `sslmode=verify-full` and a non-`postgres` database role. These checks do not replace deployment-level secret management, verified TLS certificates or database grants. Test mode also ignores `.env` unless an integration test explicitly loads it.

## Local PostgreSQL lifecycle on this machine

Official EDB PostgreSQL binaries are installed separately at `E:\coach_venktesh_flutter_starter\postgres-local\pgsql`. The cluster is `postgres-local\data`, bound only to `127.0.0.1:5432`. It is not a Windows service and does not start automatically after reboot. No firewall rules or global PATH changes are required.

```powershell
$pgRoot = 'E:\coach_venktesh_flutter_starter\postgres-local'
& "$pgRoot\pgsql\bin\pg_ctl.exe" -D "$pgRoot\data" -l "$pgRoot\postgresql.log" -w start
& "$pgRoot\pgsql\bin\pg_ctl.exe" -D "$pgRoot\data" status
# Stop gracefully when finished:
& "$pgRoot\pgsql\bin\pg_ctl.exe" -D "$pgRoot\data" -m fast -w stop
```

Do not run `initdb` against existing data. The database is `coach_venktesh_dev`. `coach_owner` owns the schema/database but has no superuser, role-creation or database-creation privileges. `coach_api` can connect/use the schema, SELECT foundation tables, and perform SELECT, INSERT, UPDATE, DELETE on Phase B2 tables (`users`, `user_profiles`, `sessions`, `otp_challenges`), but cannot create tables. Admin credentials are retained in the access-restricted `postgres-local\.secrets` directory for local maintenance only.

## Prisma and migrations

Prisma 7 uses root `prisma.config.ts` for the connection URL and migration path. The generated ESM TypeScript client lives under ignored `src/generated/prisma`. It uses the PostgreSQL driver adapter. No credentials are embedded in `schema.prisma`.

```powershell
npm run prisma:generate
npm run prisma:validate
npm run db:migrate
npm run db:status
```

Applied migrations:
- `20261120000100_foundation`: `system_metadata`
- `20261120000200_auth_and_profiles`: `users`, `user_profiles`, `sessions`, `otp_challenges`

## Available Endpoints

### Health
- `GET /api/v1/health`: Public database connectivity and environment health check.

### Authentication
MyProFunnels generates and verifies six-digit SMS codes valid for five minutes. Configure the backend-only key and OTP settings from .env.example. The client sends the local challenge ID during verification. Each challenge permits five attempts and a single successful verification. Automated tests use isolated fixtures.
- `POST /api/v1/auth/request-otp`: Request OTP for a phone number (Indian mobile, 60-second cooldown, five sends per rolling hour).
- `POST /api/v1/auth/verify-otp`: Verify 6-digit OTP code, provision user and profile, issue bearer session token.
- `POST /api/v1/auth/logout`: Revoke active session (requires `Authorization: Bearer <token>`).
- `GET /api/v1/auth/sessions`: List active sessions for authenticated user.
- `DELETE /api/v1/auth/sessions/:id`: Revoke specific session.

### Profile
- `GET /api/v1/profile`: Retrieve profile of authenticated user.
- `PATCH /api/v1/profile`: Update profile fields (`name`, `email`, `notificationsEnabled`, `bio`, `avatarUrl`).

## Run and check

```powershell
npm run build
npm start
# In separate terminal:
Invoke-RestMethod http://127.0.0.1:3000/api/v1/health
```

## Validation

```powershell
npm run build       # ESM production compile
npm run lint        # ESLint checks (0 errors)
npm test            # 13 unit tests (phone, OTP, session, config, startup)
npm run test:e2e    # 8 HTTP e2e tests (health, auth, profile lifecycle)
npm run test:db     # 1 integration test against dedicated PostgreSQL
```

See [architecture](docs/backend_architecture.md), [database plan](docs/database_plan.md), and [Phase B2 completion report](docs/phase_b2_completion_report.md). Do not start B3 or connect Flutter until authorized.

## Phase B3
See [Courses & Learning API](docs/courses_learning_api.md), [Video Delivery Architecture](docs/video_delivery_architecture.md), and [B3 completion results](docs/phase_b3_completion_report.md). The optional sample seed requires explicit opt-in; it never runs on API startup. No Flutter integration was performed.
