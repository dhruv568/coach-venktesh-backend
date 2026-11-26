# Courses and learning API — B3

All paths below are relative to `/api/v1`. IDs are database UUIDs, not Flutter's local fixture IDs. Protected requests reuse B2 `Authorization: Bearer <opaque-session-token>` and `AuthGuard`. The account is always derived from the validated session; request-supplied user IDs are rejected.

## Database model

Category has many Courses; Course has ordered Lessons and account Enrollments; User has Enrollments and LessonProgress; Lesson has account LessonProgress. UUIDs use `gen_random_uuid()`; timestamps use TIMESTAMPTZ(6). Existing User/Profile/Session/OTP tables are retained.

| Table | Important fields and invariants |
|---|---|
| categories | name, unique slug, description, display_order, is_active, timestamps; order >= 0 |
| courses | category FK, title, unique slug, descriptions, public thumbnail reference, instructor name, integer price_minor >= 0, uppercase currency, difficulty, duration_seconds >= 0, publication status, timestamps |
| lessons | course FK, title/description, unique course/display_order, duration_seconds >= 0, private provider-independent media_reference, is_preview, publication status, timestamps |
| enrollments | user/course FKs with unique pair; ACTIVE/REVOKED status, FREE/VERIFIED_PURCHASE/ADMIN_GRANT source, enrolled_at/updated_at |
| lesson_progress | user/lesson FKs with unique pair; nonnegative position, IN_PROGRESS/COMPLETED, consistent completed_at, positive version, updated_at |

Foreign keys restrict deletion of referenced learning records. Indexes cover publication/category/difficulty, lesson ordering, active account enrollment, and account progress recency. Runtime role can SELECT catalogue tables and SELECT/INSERT/UPDATE enrollment/progress tables; it cannot edit course prices or publication. Only the migration owner performs DDL. No DELETE grant was added for B3.

Migration: `20261121000100_courses_learning`. It is additive and transactional; no reset, table deletion or existing record rewrite. Position-vs-duration validation crosses tables and is enforced in the learning service. Database checks independently enforce nonnegative values and completion timestamp consistency.

## Endpoint catalogue

| Method | Path | Access / result |
|---|---|---|
| GET | /categories | Public active categories; paginated |
| GET | /courses | Public published courses in active categories; paginated/search/filter |
| GET | /courses/:courseId | Public published metadata; otherwise 404 |
| GET | /courses/:courseId/lessons | Public published curriculum metadata only; paginated |
| POST | /courses/:courseId/enrollments | Authenticated free enrollment; empty body only |
| GET | /me/courses | Current account's active published courses and progress; paginated |
| GET | /me/courses/:courseId/enrollment | Current active enrollment; otherwise 403/404 |
| GET | /me/courses/:courseId/progress | Server-calculated published-course progress |
| GET | /me/courses/:courseId/lessons/:lessonId/progress | Saved position/completion/version; default version 0 if absent |
| PUT | /me/courses/:courseId/lessons/:lessonId/progress | Save client-reported position with expectedVersion |
| PUT | /me/courses/:courseId/lessons/:lessonId/completion | Explicit completion with expectedVersion |
| GET | /courses/:courseId/lessons/:lessonId/media-access | Authentication and active enrollment required; B3 returns 503 because no delivery provider exists |

The public lesson list is curriculum metadata, not video access. Neither public course nor lesson projections contain `mediaReference`. Preview flags are metadata only in B3; they do not bypass enrollment or expose playable media. Inactive categories and draft/archived courses/lessons are excluded. Unknown/inaccessible publication IDs return 404, not private metadata.

## Queries and examples

Pagination: `page=1`, `pageSize=20`; pageSize range 1–50, page range 1–100000. Repeated/unknown parameters, wrong types, invalid UUIDs or enums are rejected. Course queries additionally accept `search` (trimmed, max 100), `categoryId` (UUID), and `difficultyLevel` (`BEGINNER`, `INTERMEDIATE`, `ADVANCED`, `ALL_LEVELS`). Clients cannot request unpublished status. Search matches title or short description case-insensitively.

Course ordering is title then UUID; category ordering display order then UUID; lessons display order then UUID; My Learning enrollment time descending then UUID. List responses contain `items`, `total`, `page`, `pageSize`. Listing/counting use a repeatable database snapshot. Deep offset pagination and substring search are adequate for this phase; cursor pagination/search indexes should be evaluated against real catalogue volume.

```http
GET /api/v1/courses?search=calm&page=1&pageSize=20&difficultyLevel=BEGINNER
POST /api/v1/courses/<course-uuid>/enrollments
Authorization: Bearer <opaque-session-token>
Content-Type: application/json

{}
```

Free enrollment uses the database price, never a Flutter amount. The unique account/course pair and a transaction-scoped lock make concurrent retries return the existing enrollment. An existing authorized ACTIVE paid enrollment may be looked up, but a client request cannot create it. REVOKED enrollment is never silently reactivated. Paid requests without existing access return 403.

`TrustedEnrollmentService` is an internal boundary with a disabled implementation that throws; no HTTP endpoint, verified boolean, gateway integration or paid grant operation is implemented. Future billing must establish server-verified order ownership and entitlement before enabling it.

Save position:
```json
{"positionSeconds":42,"expectedVersion":0}
```
Absent progress starts at version 0; the first write returns version 1. Subsequent writes require the current version. Negative, fractional, or beyond-duration positions return 400; lesson/course mismatch or unpublished lesson returns 404; missing active enrollment returns 403. Unknown properties, including `userId`, are rejected.

Complete explicitly:
```json
{"expectedVersion":1}
```

Per-account/lesson transaction locks serialize concurrent updates. A stale differing update returns 409 with a safe error; fetch the current progress and reconcile before retrying. Identical position retries and repeated completion return current state without incrementing the version or changing completion time. Completion never reverses due to a seek. Reaching the last second does not automatically complete a lesson, and reading/opening a lesson creates no progress record.

Representative summary:
```json
{
  "courseId":"<course-uuid>",
  "totalLessons":2,
  "completedLessons":1,
  "completedLessonIds":["<lesson-uuid>"],
  "completionPercentage":50,
  "lastAccessedLesson":{"id":"<lesson-uuid>","title":"Sample lesson"},
  "resume":{"lessonId":"<next-lesson-uuid>","positionSeconds":0},
  "clientReported":true
}
```

Only published lessons count in numerator/denominator. Empty courses return zero percent and null resume; fully completed courses return 100 percent and null resume. Resume prefers the most recently updated unfinished lesson, otherwise the first unfinished lesson. Last accessed means latest saved/completed progress, not proof of a player opening. Stored position is bounded to the current duration in resume summaries. Playback reports are not independently verified viewing or a certification signal.

My Learning batches lesson and progress reads for the selected course page; it does not query once per course. Response fields are DTO projections rather than private media/provider objects.

## Optional development seed

```powershell
$env:SEED_SAMPLE_DATA='true'
npm run seed:sample
Remove-Item Env:SEED_SAMPLE_DATA
```

Requires NODE_ENV development/test, a loopback database whose name ends `_dev` or `_test`, and migration-owner credentials. Never runs on server startup or automatically in production. Stable UUID/slug sample courses are labelled sample; one free and one INR100 development fixture are not official pricing. Existing matching categories/courses are not updated; existing course lessons are not replaced. The seed is transactionally repeatable. Tests exercised it with rollback; it was not populated into the development catalogue as part of B3.

## Flutter adapter plan (not implemented)

Keep current screens and navigation. A future API CourseRepository maps backend UUID/category metadata and enum difficulty to current Flutter models, converts duration seconds to display minutes, and maps page responses to a next-page cursor/offset. Course descriptions map to existing summary/detail UI; outcomes have no new authoritative field in B3. Do not hardcode fixture IDs or assume they match UUIDs.

A future LearningRepository replaces device-wide LearningStore/WatchPositionRepository with account-specific My Learning and lesson endpoints. Retain returned versions, send only the selected course/lesson ID and progress fields, handle 401/403/409 distinctly, and clear account-bound caches on logout/account switch. Do not upload or merge local demo enrollment/progress automatically. Acquire media only through the protected media-access boundary when a provider is implemented.

B2 still offers development/test OTP fixtures; those are not real SMS verification. No external authentication or payment integration was added in B3.
