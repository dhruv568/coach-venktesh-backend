# Live Classes & Schedule API Specification

## Overview

The Live Classes API provides published session discovery, access-controlled registration, capacity limits with race condition prevention, registration cancellation, and unified schedule management.

## Base URL
`/api/v1`

---

## Endpoints

### 1. List Published Live Sessions
- **Endpoint**: `GET /api/v1/live-sessions`
- **Auth**: Public
- **Query Parameters**:
  - `page` (optional integer, default 1)
  - `pageSize` (optional integer, max 50, default 20)
  - `status` (optional `LiveSessionStatus`: `SCHEDULED`, `LIVE`, `COMPLETED`, `CANCELLED`)
  - `from` (optional ISO 8601 string)
  - `to` (optional ISO 8601 string)
- **Response** (200 OK):
  ```json
  {
    "items": [
      {
        "id": "b4000000-0000-4000-8000-000000000010",
        "title": "An Evening of Guided Reflection",
        "slug": "sample-evening-reflection",
        "description": "A sample group session for slowing down, setting intentions and finding stillness.",
        "instructorName": "Dr. Venktesh",
        "startAt": "2026-11-22T13:00:00.000Z",
        "endAt": "2026-11-22T13:45:00.000Z",
        "durationMinutes": 45,
        "capacity": 100,
        "accessType": "FREE",
        "sessionStatus": "SCHEDULED",
        "courseId": null,
        "priceMinor": 0,
        "currency": "INR",
        "registeredCount": 12
      }
    ],
    "total": 1,
    "page": 1,
    "pageSize": 20
  }
  ```
- **Security & Redaction**:
  - Only sessions with `publicationStatus = 'PUBLISHED'` are exposed.
  - Internal streaming fields (`mediaProvider`, `externalSessionReference`) are strictly redacted from all public responses.

---

### 2. Get Live Session Details
- **Endpoint**: `GET /api/v1/live-sessions/:sessionId`
- **Auth**: Public (Optional Bearer token for user registration status)
- **Path Parameters**:
  - `sessionId`: Session UUID or unique slug
- **Response** (200 OK):
  ```json
  {
    "id": "b4000000-0000-4000-8000-000000000010",
    "title": "An Evening of Guided Reflection",
    "slug": "sample-evening-reflection",
    "description": "A sample group session for slowing down, setting intentions and finding stillness.",
    "instructorName": "Dr. Venktesh",
    "startAt": "2026-11-22T13:00:00.000Z",
    "endAt": "2026-11-22T13:45:00.000Z",
    "durationMinutes": 45,
    "capacity": 100,
    "accessType": "FREE",
    "sessionStatus": "SCHEDULED",
    "courseId": null,
    "priceMinor": 0,
    "currency": "INR",
    "registeredCount": 12,
    "isRegistered": true,
    "registration": {
      "id": "uuid",
      "status": "REGISTERED",
      "reminderEnabled": true,
      "registeredAt": "2026-11-21T12:00:00.000Z"
    }
  }
  ```

---

### 3. Register for Live Session
- **Endpoint**: `POST /api/v1/live-sessions/:sessionId/register`
- **Auth**: Bearer token (`AuthGuard`)
- **Request Body**:
  ```json
  {
    "reminderEnabled": true
  }
  ```
- **Response** (201 Created):
  ```json
  {
    "id": "uuid",
    "userId": "uuid",
    "sessionId": "b4000000-0000-4000-8000-000000000010",
    "status": "REGISTERED",
    "reminderEnabled": true,
    "registeredAt": "2026-11-21T18:00:00.000Z"
  }
  ```
- **Access Control & Eligibility Rules**:
  - `FREE`: Available immediately to any authenticated user.
  - `ENROLLMENT_RESTRICTED`: The system verifies server-side that the user has an `ACTIVE` enrollment record for the associated `courseId`. If not enrolled, returns `403 Forbidden` (`Access restricted: Enrolled course students only`).
  - `PAID`: Returns `403 Forbidden` (`Paid live class registration requires verified payment checkout`). Payment must be handled through Phase B5 payment gateway.
- **Capacity Enforcement**:
  - Enforced atomically using transaction-level locking (`pg_advisory_xact_lock`).
  - If registered active attendee count equals or exceeds `capacity`, returns `409 Conflict` (`This live class has reached maximum attendee capacity`).
- **Idempotency**:
  - Registering again for an already-registered session returns the existing registration record without error.

---

### 4. Cancel Live Session Registration
- **Endpoint**: `POST /api/v1/live-sessions/:sessionId/cancel-registration`
- **Auth**: Bearer token (`AuthGuard`)
- **Response** (201 Created):
  ```json
  {
    "success": true,
    "message": "Registration cancelled"
  }
  ```
- **Rules**:
  - Releases the seat immediately, allowing other users to register.
  - Automatically invalidates any pending reminder preferences for this session.

---

### 5. My Schedule
- **Endpoint**: `GET /api/v1/me/schedule`
- **Auth**: Bearer token (`AuthGuard`)
- **Query Parameters**:
  - `timeframe` (optional: `upcoming`, `past`, `all`, default `upcoming`)
  - `from` (optional ISO 8601 string)
  - `to` (optional ISO 8601 string)
- **Response** (200 OK):
  ```json
  {
    "items": [
      {
        "id": "uuid",
        "type": "CONSULTATION",
        "title": "Spiritual Healing Consultation",
        "description": "Personal reflection session",
        "startAt": "2026-11-22T03:30:00.000Z",
        "endAt": "2026-11-22T04:15:00.000Z",
        "durationMinutes": 45,
        "status": "UPCOMING",
        "instructorOrProvider": "Dr. Venktesh",
        "referenceId": "b4000000-0000-4000-8000-000000000001",
        "reminderEnabled": true,
        "canCancel": true,
        "canReschedule": true
      },
      {
        "id": "uuid",
        "type": "LIVE_SESSION",
        "title": "An Evening of Guided Reflection",
        "description": "Guided group session",
        "startAt": "2026-11-22T13:00:00.000Z",
        "endAt": "2026-11-22T13:45:00.000Z",
        "durationMinutes": 45,
        "status": "UPCOMING",
        "instructorOrProvider": "Dr. Venktesh",
        "referenceId": "b4000000-0000-4000-8000-000000000010",
        "reminderEnabled": true,
        "canCancel": true,
        "canReschedule": false
      }
    ],
    "count": 2,
    "retrievedAt": "2026-11-21T18:00:00.000Z"
  }
  ```
- **Design & User Isolation**:
  - Unifies bookings and live class registrations in a single chronologically sorted feed.
  - Strict account isolation prevents any user from viewing another user's scheduled appointments or live classes.

---

### 6. Update Reminder Preferences
- **Endpoint**: `PATCH /api/v1/me/schedule/reminders/:entityId`
- **Auth**: Bearer token (`AuthGuard`)
- **Request Body**:
  ```json
  {
    "isEnabled": false,
    "minutesBefore": 60
  }
  ```
- **Response** (200 OK):
  ```json
  {
    "entityId": "uuid",
    "isEnabled": false,
    "minutesBefore": 60,
    "status": "PENDING"
  }
  ```
