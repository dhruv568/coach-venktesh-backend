# Video delivery boundary — Phase B3

PostgreSQL stores private, provider-independent lesson `mediaReference` metadata. Public catalogue projections exclude it. The API does not host video, return storage credentials, or stream video bytes.

`MediaAccessService` validates the existing B2 session (controller guard), published course/category, active account enrollment and requested lesson membership/publication before consulting `MediaDeliveryProvider`. The default `UnconfiguredMediaProvider` returns service-unavailable; no playable URL or fake successful delivery is created. Even lessons labelled preview require enrollment at this phase. Protected media tests verify 401, 403 and authorized-but-unconfigured 503, and absence of private references.

Future integration should replace the provider behind this interface, returning short-lived, scoped playback authorization/URLs with expiry for the authorized lesson. Secrets remain server-side. A dedicated video service and CDN deliver media directly to the player; NestJS handles access checks and progress metadata only. Do not tunnel video bytes through the API. Signed URL issuance should account for revocation, session validity, TTL, clock skew and logging redaction. Provider tokens/URLs must never appear in public catalogue caches or request logs.

The Flutter LessonMediaRepository will request access only after authenticated enrollment validation, and the existing player lifecycle/controller disposal should remain intact. An unavailable provider must be an informative empty/error state, not simulated playback. Progress API reports remain client-reported and are not proof of viewing or billing events.

The long-term target is 10,000 simultaneous viewers, not a measured capability. CDN delivery keeps that traffic out of the API. Before claiming capacity, test catalogue/access/progress QPS, connection pool saturation, signing service limits, geographic/CDN behavior, retry storms, token refresh, failure recovery and realistic playback workloads. Use bounded progress reporting (for example periodic updates plus pause/exit) and conflict reconciliation rather than per-frame API calls. No load test, autoscaling deployment, media cache or provider integration was performed in B3.

No Mux, Vimeo, YouTube, AWS media, Zoom or other external integration is implemented.
