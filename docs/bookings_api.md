# Consultation Services & Bookings API Specification

## Overview

The Consultations and Bookings API provides authoritative service discovery, appointment slot availability calculation, concurrency-safe booking creation, cancellation, atomic rescheduling, and booking history.

## Base URL
`/api/v1`

---

## Endpoints

### 1. List Consultation Services
- **Endpoint**: `GET /api/v1/consultations`
- **Auth**: Public
- **Query Parameters**:
  - `page` (optional integer, min 1, default 1)
  - `pageSize` (optional integer, min 1, max 50, default 20)
  - `search` (optional string, max 100 characters)
  - `isActive` (optional boolean, default true)
- **Response** (200 OK):
  ```json
  {
    "items": [
      {
        "id": "b4000000-0000-4000-8000-000000000001",
        "title": "Spiritual Healing Consultation",
        "slug": "sample-spiritual-healing",
        "description": "Sample space for personal reflection and spiritual wellbeing.",
        "durationMinutes": 45,
        "priceMinor": 0,
        "currency": "INR",
        "bookingType": "INDIVIDUAL_SESSION",
        "isActive": true
      }
    ],
    "total": 1,
    "page": 1,
    "pageSize": 20
  }
  ```

---

### 2. Get Consultation Service Details
- **Endpoint**: `GET /api/v1/consultations/:serviceId`
- **Auth**: Public
- **Path Parameters**:
  - `serviceId`: Service UUID or unique slug
- **Response** (200 OK):
  ```json
  {
    "id": "b4000000-0000-4000-8000-000000000001",
    "title": "Spiritual Healing Consultation",
    "slug": "sample-spiritual-healing",
    "description": "Sample space for personal reflection and spiritual wellbeing.",
    "durationMinutes": 45,
    "priceMinor": 0,
    "currency": "INR",
    "bookingType": "INDIVIDUAL_SESSION",
    "isActive": true
  }
  ```

---

### 3. Get Service Appointment Availability
- **Endpoint**: `GET /api/v1/consultations/:serviceId/availability`
- **Auth**: Public
- **Query Parameters**:
  - `from` (required ISO 8601 string, e.g. `2026-11-22T00:00:00.000Z`)
  - `to` (required ISO 8601 string, e.g. `2026-11-25T23:59:59.000Z`, max 62 days range)
  - `timezone` (optional string, default `Asia/Kolkata`)
- **Response** (200 OK):
  ```json
  {
    "serviceId": "b4000000-0000-4000-8000-000000000001",
    "serviceTitle": "Spiritual Healing Consultation",
    "durationMinutes": 45,
    "timezone": "Asia/Kolkata",
    "slots": [
      {
        "startAt": "2026-11-22T03:30:00.000Z",
        "endAt": "2026-11-22T04:15:00.000Z"
      },
      {
        "startAt": "2026-11-22T04:15:00.000Z",
        "endAt": "2026-11-22T05:00:00.000Z"
      }
    ]
  }
  ```
- **Rules**:
  - Rejects past time slots and any slots within 2 hours of current time.
  - Oplaps with active bookings (`CONFIRMED` or unexpired `PENDING_PAYMENT`) are excluded from availability.
  - Considers day overrides and holidays defined in `availability_overrides`.

---

### 4. Create Booking
- **Endpoint**: `POST /api/v1/bookings`
- **Auth**: Bearer token (`AuthGuard`)
- **Headers**:
  - `Authorization: Bearer <token>`
- **Request Body**:
  ```json
  {
    "consultationServiceId": "b4000000-0000-4000-8000-000000000001",
    "startAt": "2026-11-22T03:30:00.000Z",
    "clientNotes": "Optional notes for the session",
    "idempotencyKey": "unique-client-generated-uuid"
  }
  ```
- **Response** (201 Created):
  ```json
  {
    "id": "uuid",
    "userId": "uuid",
    "consultationServiceId": "b4000000-0000-4000-8000-000000000001",
    "startAt": "2026-11-22T03:30:00.000Z",
    "endAt": "2026-11-22T04:15:00.000Z",
    "status": "CONFIRMED",
    "paymentStatus": "NOT_REQUIRED",
    "priceMinorSnapshot": 0,
    "currency": "INR",
    "expiresAt": null,
    "service": {
      "id": "b4000000-0000-4000-8000-000000000001",
      "title": "Spiritual Healing Consultation",
      "slug": "sample-spiritual-healing",
      "durationMinutes": 45,
      "priceMinor": 0,
      "currency": "INR"
    }
  }
  ```
- **Pricing & Payment Behavior**:
  - For free services (`priceMinor == 0`): Status is immediately `CONFIRMED`, `paymentStatus` is `NOT_REQUIRED`.
  - For paid services (`priceMinor > 0`): Status is set to `PENDING_PAYMENT`, `paymentStatus` is `PENDING`, and `expiresAt` is set to 15 minutes in the future.
  - Client cannot specify prices, statuses, or user IDs; server authoritative prices are used exclusively.
- **Errors**:
  - `400 Bad Request`: Validation failure, appointment in past, or startAt within 2 hours.
  - `404 Not Found`: Service does not exist or is inactive.
  - `409 Conflict`: The requested appointment slot has already been booked by another user or is currently reserved.

---

### 5. Get User Bookings
- **Endpoint**: `GET /api/v1/bookings/me`
- **Auth**: Bearer token (`AuthGuard`)
- **Query Parameters**:
  - `page` (optional integer, default 1)
  - `pageSize` (optional integer, max 50, default 20)
  - `status` (optional `BookingStatus`: `CONFIRMED`, `PENDING_PAYMENT`, `CANCELLED`, `COMPLETED`, `EXPIRED`)
  - `timeframe` (optional: `upcoming`, `past`, `all`)
- **Response** (200 OK):
  ```json
  {
    "items": [
      {
        "id": "uuid",
        "userId": "uuid",
        "consultationServiceId": "uuid",
        "startAt": "2026-11-22T03:30:00.000Z",
        "endAt": "2026-11-22T04:15:00.000Z",
        "status": "CONFIRMED",
        "paymentStatus": "NOT_REQUIRED",
        "priceMinorSnapshot": 0,
        "currency": "INR",
        "service": {
          "id": "uuid",
          "title": "Spiritual Healing Consultation",
          "slug": "sample-spiritual-healing",
          "durationMinutes": 45,
          "priceMinor": 0,
          "currency": "INR"
        }
      }
    ],
    "total": 1,
    "page": 1,
    "pageSize": 20
  }
  ```

---

### 6. Get Booking Details
- **Endpoint**: `GET /api/v1/bookings/:bookingId`
- **Auth**: Bearer token (`AuthGuard`)
- **Access Control**: Users can only retrieve bookings they own; attempting to access another user's booking returns 404.

---

### 7. Cancel Booking
- **Endpoint**: `POST /api/v1/bookings/:bookingId/cancel`
- **Auth**: Bearer token (`AuthGuard`)
- **Request Body**:
  ```json
  {
    "reason": "Personal conflict"
  }
  ```
- **Response** (201 Created):
  ```json
  {
    "id": "uuid",
    "status": "CANCELLED",
    "cancelledAt": "2026-11-21T18:00:00.000Z",
    "cancellationReason": "Personal conflict"
  }
  ```
- **Rules**:
  - Releases the booked slot immediately, allowing other users to book it.
  - Automatically cancels any pending reminder jobs.
  - Paid bookings retain payment records; cancellation leaves refund processing to the payment boundary.

---

### 8. Reschedule Booking
- **Endpoint**: `POST /api/v1/bookings/:bookingId/reschedule`
- **Auth**: Bearer token (`AuthGuard`)
- **Request Body**:
  ```json
  {
    "newStartAt": "2026-11-23T04:30:00.000Z"
  }
  ```
- **Response** (201 Created): Updated booking with new `startAt` and `endAt`.
- **Rules**:
  - Executed inside an atomic transaction with advisory locks.
  - Validates `newStartAt` is at least 2 hours in advance and not colliding with any other active booking.
  - Frees the previous time slot and claims the new time slot atomically.
  - Recalculates reminder schedule for the new slot.
