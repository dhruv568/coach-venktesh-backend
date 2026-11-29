# Phase 23 — Real-Time Student Support Chat API Contract

## Overview

Private 1:1 student-to-support real-time chat backed by NestJS, Socket.IO (`/chat` namespace), Prisma + PostgreSQL, existing opaque session-token authentication, and Firebase Cloud Messaging (FCM).

- **HTTP Base Prefix**: `/api/v1`
- **Socket.IO Namespace**: `/chat`
- **Authentication**: Existing opaque bearer session token (`Authorization: Bearer <token>` for REST; `handshake.auth.token` or `Authorization` header for Socket.IO). No JWTs or separate auth system.
- **Privacy & Safety**:
  - 1:1 student <-> Coach Dr. Venktesh Support only (no student-to-student messaging).
  - Non-disappearing, auditable message history (`DELETE` is not granted to runtime `coach_api` role).
  - Generic FCM push notification copy only (never includes private chat message contents).
  - Attachment/voice contracts are defined, but uploads/downloads remain disabled (`503`) until private signed object storage and malware scanning are configured.

---

## Database Schema (PostgreSQL / Prisma)

Migration sequence:
1. `prisma/migrations/20261129000300_chat_enum_values/migration.sql` — adds `SUPPORT_CHAT_REPLY` to `"NotificationCategory"`.
2. `prisma/migrations/20261129000400_phase23_support_chat/migration.sql` — creates `chat_conversations`, `chat_messages`, `chat_attachments`, `chat_reports`, indexes, foreign keys, Super Admin `chat:read` / `chat:reply` / `chat:moderate` permissions, and `coach_api` grants.

Models:
- `ChatConversation`: `id`, `studentUserId` (unique), `status` (`OPEN | IN_PROGRESS | RESOLVED | CLOSED`), `assignedAdminId`, `studentBlocked`, `studentBlockedAt`, `lastMessageAt`, `lastMessagePreview`, `lastMessageSenderRole`, `studentUnreadCount`, `adminUnreadCount`, `createdAt`, `updatedAt`.
- `ChatMessage`: `id`, `conversationId`, `senderUserId`, `senderRole` (`STUDENT | SUPPORT_ADMIN`), `clientMessageId`, `messageType` (`TEXT | IMAGE | DOCUMENT | VOICE | SYSTEM`), `textContent`, `deliveredAt`, `readAt`, `readByUserId`, `createdAt`. Unique on `(conversationId, senderUserId, clientMessageId)`.
- `ChatAttachment`: `id`, `messageId`, `storageProvider`, `storageKey`, `originalFileName`, `mimeType`, `fileSizeBytes`, `durationSeconds`, `scanStatus` (`PENDING | CLEAN | INFECTED | REJECTED`), `scannedAt`, `createdAt`.
- `ChatReport`: `id`, `reporterUserId`, `conversationId`, `messageId`, `reason`, `details`, `status` (`OPEN | UNDER_REVIEW | ACTION_TAKEN | DISMISSED`), `reviewedByUserId`, `reviewedAt`, `moderationNotes`, `createdAt`, `updatedAt`.

---

## Student REST Endpoints (`/api/v1/chat/*`)

All endpoints require `AuthGuard` (valid active session, `role === 'USER'`, `status === 'ACTIVE'`).

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/v1/chat/conversation` | Get or initialize student's support conversation + initial message page (`?limit=30&cursor=...&after=...`). |
| `GET` | `/api/v1/chat/messages` | Cursor-paginated message history (`cursor` for older pages, `after` for reconnect catch-up, `limit` 1..100). |
| `POST` | `/api/v1/chat/messages` | Idempotent text send (`{ clientMessageId?, text, messageType? }`). Returns `{ message, conversation, idempotentReplay }`. |
| `POST` | `/api/v1/chat/messages/:messageId/read` | Marks a support message as read and returns updated `unreadCount`. |
| `POST` | `/api/v1/chat/read-all` | Marks all unread support messages as read (`unreadCount: 0`). |
| `GET` | `/api/v1/chat/unread-count` | Returns `{ conversationId, unreadCount }`. |
| `POST` | `/api/v1/chat/report` | Creates a moderation report (`{ messageId?, reason, details? }`). |
| `PUT` | `/api/v1/chat/block` | Blocks or unblocks support chat (`{ blocked?: boolean }`). |
| `GET` | `/api/v1/chat/attachments/capabilities` | Returns attachment policy (`attachmentsEnabled: false`, MIME/size limits). |
| `POST` | `/api/v1/chat/attachments/upload-url` | Validates attachment contract (`400` invalid MIME/size) and returns `503` while disabled. |
| `GET` | `/api/v1/chat/attachments/:attachmentId/download` | Ownership + scan-status gated download (`503` while disabled). |

---

## Super Admin Website REST Endpoints (`/api/v1/admin/chat/*`)

Protected by `AuthGuard`, `PermissionsGuard`, `RecentAuthGuard` and `SUPER_ADMIN` permissions (`chat:read`, `chat:reply`, `chat:moderate`).

| Method | Path | Permission | Purpose |
| --- | --- | --- | --- |
| `GET` | `/api/v1/admin/chat/conversations` | `chat:read` | Paginated inbox with `search`, `status`, `unreadOnly`, `assignedAdminId`, `page`, `pageSize`. |
| `GET` | `/api/v1/admin/chat/conversations/:id` | `chat:read` | Full conversation detail with masked student phone/email. |
| `GET` | `/api/v1/admin/chat/conversations/:id/messages` | `chat:read` | Cursor-paginated message history (`cursor`, `after`, `limit`). |
| `POST` | `/api/v1/admin/chat/conversations/:id/messages` | `chat:reply` | Idempotent support reply + Socket.IO broadcast + audit log + generic FCM push. |
| `POST` | `/api/v1/admin/chat/conversations/:id/read` | `chat:read` | Marks all unread student messages in conversation as read + audit log. |
| `PATCH` | `/api/v1/admin/chat/conversations/:id/status` | `chat:moderate` | Updates `status` (`OPEN | IN_PROGRESS | RESOLVED | CLOSED`) and/or `assignedAdminId` + audit log. |
| `GET` | `/api/v1/admin/chat/reports` | `chat:read` | Paginated moderation reports (`status`, `conversationId`, `page`, `pageSize`). |
| `PATCH` | `/api/v1/admin/chat/reports/:id` | `chat:moderate` | Updates report `status` & `moderationNotes` + audit log. |

---

## Socket.IO `/chat` Namespace Contract

### Connection & Authentication
- Connect to `<ORIGIN>/chat` with `auth: { token: "<opaque-session-token>" }` (or `Authorization: Bearer <token>` header).
- Server validates opaque token via `SessionService.validateSessionStatus`, verifies `CORS_ALLOWED_ORIGINS` if `Origin` header is set, rate-limits connections per IP, and joins server-authorized rooms (`user:<id>`, `conversation:<id>` for students, `admin:support` for `SUPER_ADMIN`).
- On success, server emits `chat:connected`: `{ userId, role, conversationId }`.
- On invalid/revoked/replaced session, server emits `auth:error`: `{ code, message }` and disconnects.
- Active sockets are also immediately disconnected on session replacement, logout, or admin revocation.

### Events
- `conversation:join` (Client -> Server, ack): `{ conversationId }` — Super Admin subscribes to a specific conversation room; students may only join their own.
- `message:send` (Client -> Server, ack): `{ clientMessageId?, text, messageType?, conversationId? }` — persists in PostgreSQL before emitting `message:ack` and `message:new`.
- `message:ack` (Server -> Sender): `{ ok, clientMessageId, messageId, conversationId, createdAt, deliveredAt, readAt, idempotentReplay }`.
- `message:new` (Server -> Room): `{ id, conversationId, senderUserId, senderRole, senderName, clientMessageId, messageType, textContent, attachments, deliveredAt, readAt, createdAt }`.
- `message:read` (Client -> Server & Server -> Room): Client sends `{ conversationId?, messageId?, readAll? }`; Server broadcasts `{ conversationId, messageIds, readAt, readByUserId, readerRole }`.
- `message:delivered` (Client -> Server): `{ conversationId?, messageIds }` — updates `deliveredAt` only when genuinely confirmed by recipient socket.
- `typing:start` / `typing:stop` (Client -> Server & Server -> Room): `{ conversationId? }` -> broadcasts `{ conversationId, userId, senderRole, isTyping, at }`.
- `conversation:updated` (Server -> Room): `{ conversationId, studentUserId, status, isBlocked, assignedAdminId, lastMessageAt, lastMessageSenderRole, studentUnreadCount, adminUnreadCount, updatedAt }`.
- `unread:updated` (Server -> User/Admin): Student receives `{ conversationId, unreadCount }`; Admin receives `{ conversationId, adminUnreadCount }`.

---

## Firebase Push Notifications
- Support replies trigger `NotificationHooksService.prepareSupportChatReply(...)` with category `SUPPORT_CHAT_REPLY`, `dedupeKey: "chat_reply:<messageId>"`, channel `announcements`, route `/chat`, and generic copy (`"Student Support"` / `"You have a new reply from Student Support. Tap to view."`).
- Existing device opt-in (`notificationsEnabled`), active device (`isActive`), and active non-revoked session checks apply automatically.

---

## Scaling & Single-Instance Notes
- Currently uses Socket.IO's default in-memory adapter on a single NestJS instance.
- All authoritative state (messages, unread counts, idempotency, read receipts, session validity) lives in PostgreSQL.
- To scale horizontally across multiple instances later, attach `@socket.io/redis-adapter` in a custom `IoAdapter` and bridge `SessionService.revocationEvents$` over Redis Pub/Sub so cross-node sockets disconnect immediately on session revocation.
