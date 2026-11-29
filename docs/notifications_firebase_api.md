# Firebase Cloud Messaging & Notifications API Contract

Base path: `/api/v1`

This document defines the authenticated client and Super Admin notification endpoints for the **Coach Dr.Venktesh** NestJS backend, consumed by both the Flutter mobile app and the Super Admin Next.js website.

---

## 1. Environment Variables & Feature Flag

| Variable | Purpose | Notes |
|---|---|---|
| `FIREBASE_ENABLED` | `'true'` or `'false'` | Feature flag controlling FCM dispatch. When `'false'`, hook events record `PREPARED_NO_PROVIDER`. |
| `GOOGLE_APPLICATION_CREDENTIALS` | Path to local service account JSON | Used for local development. Never commit or read/log key bytes. |
| `FIREBASE_PROJECT_ID` | Firebase project ID | Used for Render / cloud env configuration. |
| `FIREBASE_CLIENT_EMAIL` | Service account client email | Used for Render / cloud env configuration. |
| `FIREBASE_PRIVATE_KEY` | Service account RSA private key (PEM or base64 PEM, `\n`-escaped supported) | Stored exclusively on backend; never returned or logged. |

---

## 2. Mobile / Client Device & Inbox Endpoints

All endpoints require `Authorization: Bearer <session_token>` (`AuthGuard`) and active non-revoked session.

### `POST /api/v1/notifications/devices`
Registers or refreshes the current authenticated device's FCM token and notification consent status. Re-assigns token ownership cleanly if a previous account on the same physical device did not unregister before session replacement.

**Request Body:**
```json
{
  "token": "<fcm-registration-token>",
  "platform": "android",
  "notificationsEnabled": true,
  "appVersion": "1.0.0"
}
```
- `platform`: `"android" | "ios" | "ANDROID" | "IOS"`
- `notificationsEnabled`: optional boolean (default `true`)
- `appVersion`: optional string (max 40)
- `deviceLabel`: optional string (max 120)

**Response (`200 OK`):** (never echoes raw `token`)
```json
{
  "id": "uuid",
  "platform": "ANDROID",
  "notificationsEnabled": true,
  "appVersion": "1.0.0",
  "deviceLabel": null,
  "isActive": true,
  "registeredAt": "2026-11-29T12:00:00.000Z",
  "lastSeenAt": "2026-11-29T12:00:00.000Z",
  "tokenRefreshedAt": null,
  "isCurrentSession": true
}
```

### `POST /api/v1/notifications/devices/unregister`
Deactivates the specified FCM token for the authenticated user (called before `/auth/logout` or when disabling notifications).

**Request Body:**
```json
{
  "token": "<fcm-registration-token>",
  "platform": "android"
}
```
**Response (`200 OK`):** `{ "unregistered": true }`

### `DELETE /api/v1/notifications/devices/current`
Deactivates all device tokens associated with the current bearer session.

**Response (`200 OK`):** `{ "unregisteredCount": 1 }`

### `GET /api/v1/notifications/devices/me`
Lists sanitized device metadata for the authenticated user. Never returns raw FCM tokens.

### `GET /api/v1/notifications/me?page=1&pageSize=20`
Returns the authenticated user's persisted notification inbox (`PROVIDER_ACCEPTED` deliveries scoped strictly to `request.user.id`).

---

## 3. Super Admin Website & Mobile Portal Endpoints

All endpoints below require:
- `Authorization: Bearer <token>` (`AuthGuard`)
- Role & Permission validation (`PermissionsGuard`)
- For mutations (`POST /campaigns`, `POST /cancel`, `POST /retry`):
  - Permission `notifications:send` (`SUPER_ADMIN` only)
  - `RecentAuthGuard` (`RECENT_AUTH_REQUIRED` triggers `/auth/step-up/request-otp` -> `/auth/step-up/verify-otp`)
  - Header `X-Admin-Confirm: true` (`CONFIRMATION_REQUIRED` if omitted)

### `GET /api/v1/admin/notifications/overview`
Permission: `notifications:read` (`ADMIN`, `SUPER_ADMIN`)

Returns:
- `firebase`: health summary + sanitized `diagnostics` (`enabled`, `credentialSource`, `initialized`, `status`, `issues`, `summary`, `lastErrorSanitized`)
- `deliverySupported`: `boolean`
- `deliveryBlockerReason`: `string | null`
- `audienceStats`: `{ totalActiveUsers, optInUsers, publishedCourses, upcomingLiveSessions, registeredDevices, activeAndroidDevices, activeIosDevices }`
- `campaignStats`: `{ scheduled, queued, dispatching, completed, partiallyFailed, failed, cancelled }`
- `recentCampaigns`: latest 15 campaigns
- `hookEvents`: latest 50 automatic event hooks
- `scheduledReminders`: latest 50 `reminder_preferences` (user phone masked)

### `GET /api/v1/admin/notifications/campaigns`
Permission: `notifications:read`

Query params: `page` (default 1), `pageSize` (default 20, max 50), `status`, `category`, `audienceType`, `search`.

**Enums:**
- `category`: `GENERAL_ANNOUNCEMENT`, `COURSE_UPDATE`, `NEW_COURSE_ANNOUNCEMENT`, `LIVE_SESSION_ANNOUNCEMENT`, `LIVE_SESSION_REMINDER`, `LIVE_SESSION_RESCHEDULED`, `LIVE_SESSION_CANCELLED`, `BOOKING_CONFIRMATION`, `BOOKING_REMINDER`, `BOOKING_RESCHEDULED`, `BOOKING_CANCELLED`, `SELECTED_USERS`
- `audienceType`: `ALL_OPTED_IN`, `COURSE_ENROLLED`, `LIVE_SESSION_REGISTERED`, `LIVE_SESSION_ELIGIBLE`, `BOOKING_OWNER`, `SELECTED_USERS`
- `status`: `DRAFT`, `SCHEDULED`, `QUEUED`, `DISPATCHING`, `COMPLETED`, `PARTIALLY_FAILED`, `FAILED`, `CANCELLED`

### `GET /api/v1/admin/notifications/campaigns/:campaignId`
Permission: `notifications:read`

Returns campaign metadata, durable `jobs[]`, and per-recipient `deliveries[]` (recipient phone masked, never raw token).
Note: `providerAccepted: true` indicates Firebase FCM API acceptance; `deliveryConfirmed` remains `false` (FCM does not confirm end-device receipt).

### `POST /api/v1/admin/notifications/preview`
Permission: `notifications:read`

Validates copy (rejecting credentials/secrets), validates internal `route`, resolves target audience & active device counts, and returns preview without creating DB jobs or calling FCM.

**Request Body:**
```json
{
  "category": "GENERAL_ANNOUNCEMENT",
  "audienceType": "ALL_OPTED_IN",
  "entityType": null,
  "entityId": null,
  "userIds": null,
  "title": "Evening Angel Healing Circle",
  "body": "Join Dr. Venktesh live at 7:00 PM IST.",
  "channelId": "announcements",
  "route": "/home/live",
  "scheduledFor": "2026-12-01T13:30:00.000Z"
}
```
Audience-specific requirements:
- `COURSE_ENROLLED`: `entityType: "COURSE"`, `entityId: "<course-uuid>"`
- `LIVE_SESSION_REGISTERED` / `LIVE_SESSION_ELIGIBLE`: `entityType: "LIVE_SESSION"`, `entityId: "<session-uuid>"`
- `BOOKING_OWNER`: `entityType: "BOOKING"`, `entityId: "<booking-uuid>"`
- `SELECTED_USERS`: `userIds: ["<user-uuid>", ...]` (1..500 active user UUIDs)

**Response (`201 Created`):**
```json
{
  "category": "GENERAL_ANNOUNCEMENT",
  "audienceType": "ALL_OPTED_IN",
  "entitySummary": "All opted-in active users with registered devices",
  "title": "Evening Angel Healing Circle",
  "body": "Join Dr. Venktesh live at 7:00 PM IST.",
  "channelId": "announcements",
  "route": "/home/live",
  "scheduledFor": "2026-12-01T13:30:00.000Z",
  "targetUserCount": 42,
  "targetDeviceCount": 38,
  "devicesByPlatform": { "android": 38, "ios": 0 },
  "privacyMode": "PUBLIC_SAFE_NOTIFICATION",
  "firebaseReady": true,
  "firebaseStatus": "Healthy",
  "firebaseSummary": "...",
  "sampleDataPayload": { "category": "GENERAL_ANNOUNCEMENT", "channelId": "announcements", "route": "/home/live" }
}
```

### `POST /api/v1/admin/notifications/campaigns`
Permission: `notifications:send` + `X-Admin-Confirm: true` + recent auth (`ADMIN_RECENT_AUTH_MINUTES`).

Same request body as `/preview` plus optional `idempotencyKey` (`^[a-zA-Z0-9:_-]{8,128}$`).
Returns `{ "idempotentReplay": false, "campaign": { ... } }`.

### `POST /api/v1/admin/notifications/campaigns/:campaignId/cancel`
Permission: `notifications:send` + `X-Admin-Confirm: true` + recent auth.

Cancels a `SCHEDULED` or `QUEUED` campaign and its pending durable jobs.

### `POST /api/v1/admin/notifications/campaigns/:campaignId/retry`
Permission: `notifications:send` + `X-Admin-Confirm: true` + recent auth.

Retries `FAILED` or `PARTIALLY_FAILED` campaigns (only re-sending to `FAILED_TEMPORARY`/`PENDING` devices, never duplicating `PROVIDER_ACCEPTED` deliveries).

### `GET /api/v1/admin/troubleshooting/firebase`
Permission: `diagnostics:read`

Returns sanitized Firebase SDK configuration, active/invalidated device counts, job queue counts, recent failed jobs, and hook event counts.

## Operation and acceptance testing

The worker polls PostgreSQL every 15 seconds while the backend process runs. Scheduled jobs survive restarts. A sleeping Render instance cannot dispatch on time. Use an always-on worker or backend for time-sensitive reminders. A crash between FCM acceptance and the database update can cause a repeated push. Clients use the stable notification ID for deduplication.

For restricted audiences the push contains generic copy and opens the authenticated inbox. The full campaign message remains on the backend. Firebase acceptance is recorded separately from device receipt.

1. Use a separate local or staging Firebase project and an opted-in test device. Configure the backend service account through one of the credential sources above. Keep production credentials out of client builds.
2. Confirm the target database and run npm run db:migrate with the migration role. Start the backend with the restricted runtime role. Use the mobile app with USE_BACKEND_API=true and API_BASE_URL pointing to the test backend.
3. Sign in, grant notification permission, and check GET /notifications/devices/me. As Super Admin, preview a selected-user campaign and confirm the audience contains only the test user. An actual push requires separate owner authorization.
4. Check the campaign delivery status and the phone independently, in foreground, background and after reopening. Repeat after logout and session replacement. Enable iOS only after configuring APNs and signing capabilities.
5. For production, the owner must configure secrets, apply the reviewed migration, deploy the matching backend and client, and validate an authorized canary before a wider send.
