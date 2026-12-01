import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { createHmac, randomInt, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import dotenv from 'dotenv';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import type { Server } from 'node:http';
import request from 'supertest';
import { PrismaService } from '../src/database/prisma.service.js';
import { SessionService } from '../src/auth/services/session.service.js';
import { configureHttp } from '../src/common/http.js';
import { provisionSuperAdmin } from '../src/admin/provision-super-admin.js';
import {
  ZOOM_HTTP_TRANSPORT,
  ZoomService,
  type ZoomHttpTransport,
} from '../src/zoom/zoom.service.js';

let owner: PrismaService;
let runtime: PrismaService;
let app: INestApplication;
let server: Server;

const tag = `zoom-int-${randomUUID().slice(0, 8)}`;
const superAdminPhone = `+919${randomInt(100000000, 999999999)}`;
const adminPhone = `+918${randomInt(100000000, 999999999)}`;
const enrolledStudentPhone = `+917${randomInt(100000000, 999999999)}`;
const outsiderStudentPhone = `+916${randomInt(100000000, 999999999)}`;
const webhookSecret = `whsec_${randomUUID().replace(/-/g, '')}`;

let superAdminId = '';
let adminId = '';
let enrolledStudentId = '';
let outsiderStudentId = '';
let superAdminToken = '';
let adminToken = '';
let enrolledToken = '';
let outsiderToken = '';
let categoryId = '';
let courseId = '';
let serviceId = '';
let bookingId = '';
const createdSessionIds: string[] = [];
const createdZoomMeetingIds: string[] = [];
const createdPaymentOrderIds: string[] = [];

let nextMeetingSeq = 880000100;
const mockMeetings = new Map<
  string,
  {
    id: string;
    uuid: string;
    topic: string;
    start_time: string;
    duration: number;
    timezone: string;
    join_url: string;
    start_url: string;
    status: string;
  }
>();

function signZoomWebhook(payload: string, secret: string, ts = Math.floor(Date.now() / 1000)) {
  const sig = createHmac('sha256', secret).update(`v0:${ts}:${payload}`).digest('hex');
  return { timestamp: String(ts), signature: `v0=${sig}` };
}

before(async () => {
  const env = dotenv.parse(readFileSync('.env'));
  const migration = dotenv.parse(readFileSync('.env.migration'));
  for (const url of [env['DATABASE_URL'], migration['MIGRATION_DATABASE_URL']]) {
    assert.ok(url, 'Local integration credentials required');
    const target = new URL(url);
    assert.ok(
      ['127.0.0.1', 'localhost'].includes(target.hostname) && /_(dev|test)$/.test(target.pathname),
      'Refusing a non-local development/test target',
    );
  }

  Object.assign(process.env, {
    NODE_ENV: 'test',
    PORT: '3000',
    DATABASE_URL: env['DATABASE_URL'],
    CORS_ALLOWED_ORIGINS: 'http://127.0.0.1:4173',
    ADMIN_RECENT_AUTH_MINUTES: '15',
    ZOOM_ENABLED: 'true',
    ZOOM_ACCOUNT_ID: 'test_zoom_acct',
    ZOOM_CLIENT_ID: 'test_zoom_client_id',
    ZOOM_CLIENT_SECRET: 'test_zoom_client_secret_value',
    ZOOM_HOST_USER_ID: 'host@coachvenktesh.test',
    ZOOM_WEBHOOK_SECRET: webhookSecret,
    ZOOM_MEETING_SDK_KEY: 'test_zoom_sdk_key_value',
    ZOOM_MEETING_SDK_SECRET: 'test_zoom_sdk_secret_value_32ch',
  });

  owner = new PrismaService(new ConfigService({ DATABASE_URL: migration['MIGRATION_DATABASE_URL'] }));
  runtime = new PrismaService(new ConfigService({ DATABASE_URL: env['DATABASE_URL'] }));

  const mockTransport: ZoomHttpTransport = async (url, init) => {
    if (url.startsWith('https://zoom.us/oauth/token')) {
      return new Response(
        JSON.stringify({ access_token: 'mock_zoom_oauth_token', expires_in: 3600 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    if (init.method === 'POST' && url.includes('/meetings')) {
      const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
      const id = String(++nextMeetingSeq);
      const record = {
        id,
        uuid: `uuid-${id}`,
        topic: String(body['topic'] ?? 'Live Class'),
        start_time: String(body['start_time'] ?? new Date().toISOString()),
        duration: Number(body['duration'] ?? 60),
        timezone: String(body['timezone'] ?? 'Asia/Kolkata'),
        join_url: `https://zoom.us/j/${id}?pwd=mockpwd`,
        start_url: `https://zoom.us/s/${id}?zak=secret_host_zak_${id}`,
        status: 'waiting',
      };
      mockMeetings.set(id, record);
      createdZoomMeetingIds.push(id);
      return new Response(JSON.stringify(record), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    }

    const match = url.match(/\/meetings\/([^/?]+)/);
    const meetingId = match ? decodeURIComponent(match[1]!) : '';

    if (init.method === 'GET' && url.includes('/users/')) {
      return new Response(
        JSON.stringify({ meetings: Array.from(mockMeetings.values()) }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    if (init.method === 'GET' && meetingId) {
      const m = mockMeetings.get(meetingId);
      if (!m) return new Response(JSON.stringify({ message: 'Not found' }), { status: 404 });
      return new Response(JSON.stringify(m), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (init.method === 'PATCH' && meetingId) {
      const m = mockMeetings.get(meetingId);
      if (!m) return new Response(JSON.stringify({ message: 'Not found' }), { status: 404 });
      const patch = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
      if (typeof patch['topic'] === 'string') m.topic = patch['topic'];
      if (typeof patch['start_time'] === 'string') m.start_time = patch['start_time'];
      if (typeof patch['duration'] === 'number') m.duration = patch['duration'];
      if (typeof patch['timezone'] === 'string') m.timezone = patch['timezone'];
      return new Response(null, { status: 204 });
    }

    if (init.method === 'DELETE' && meetingId) {
      mockMeetings.delete(meetingId);
      return new Response(null, { status: 204 });
    }

    return new Response(JSON.stringify({ message: 'Unsupported mock route' }), { status: 400 });
  };

  const { AppModule } = await import('../src/app.module.js');
  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(PrismaService)
    .useValue(runtime)
    .overrideProvider(ZOOM_HTTP_TRANSPORT)
    .useValue(mockTransport)
    .compile();

  app = module.createNestApplication({ rawBody: true, logger: false });
  configureHttp(app, () => {});
  await app.listen(0, '127.0.0.1');
  server = app.getHttpServer() as Server;

  const provisioned = await provisionSuperAdmin(runtime, {
    phone: superAdminPhone,
    name: `${tag} Super Admin`,
    confirmOwnerAuthorization: true,
  });
  superAdminId = provisioned.userId;

  const [adminUser, enrolledUser, outsiderUser] = await Promise.all([
    owner.user.create({
      data: {
        phone: adminPhone,
        role: 'ADMIN',
        status: 'ACTIVE',
        profile: { create: { name: `${tag} Admin` } },
      },
    }),
    owner.user.create({
      data: {
        phone: enrolledStudentPhone,
        role: 'USER',
        status: 'ACTIVE',
        profile: { create: { name: `${tag} Enrolled` } },
      },
    }),
    owner.user.create({
      data: {
        phone: outsiderStudentPhone,
        role: 'USER',
        status: 'ACTIVE',
        profile: { create: { name: `${tag} Outsider` } },
      },
    }),
  ]);
  adminId = adminUser.id;
  enrolledStudentId = enrolledUser.id;
  outsiderStudentId = outsiderUser.id;

  const sessions = app.get(SessionService);
  superAdminToken = (await sessions.createSession(superAdminId)).token;
  adminToken = (await sessions.createSession(adminId)).token;
  enrolledToken = (await sessions.createSession(enrolledStudentId)).token;
  outsiderToken = (await sessions.createSession(outsiderStudentId)).token;

  const cat = await owner.category.create({
    data: { name: `${tag} Category`, slug: `${tag}-cat`, description: 'Zoom int cat' },
  });
  categoryId = cat.id;

  const course = await owner.course.create({
    data: {
      categoryId,
      title: `${tag} Course`,
      slug: `${tag}-course`,
      shortDescription: 'Short',
      fullDescription: 'Full',
      instructorName: 'Dr. Venktesh',
      priceMinor: 0,
      durationSeconds: 600,
      visibility: 'PUBLIC',
      publicationStatus: 'PUBLISHED',
    },
  });
  courseId = course.id;

  await owner.enrollment.create({
    data: {
      userId: enrolledStudentId,
      courseId,
      enrollmentStatus: 'ACTIVE',
      accessSource: 'FREE',
    },
  });

  const svc = await owner.consultationService.create({
    data: {
      title: `${tag} Consultation`,
      slug: `${tag}-cons`,
      description: 'Zoom consultation',
      durationMinutes: 45,
      priceMinor: 0,
      isActive: true,
    },
  });
  serviceId = svc.id;

  const booking = await owner.booking.create({
    data: {
      userId: enrolledStudentId,
      consultationServiceId: serviceId,
      startAt: new Date(Date.now() + 30 * 60_000),
      endAt: new Date(Date.now() + 75 * 60_000),
      status: 'CONFIRMED',
      paymentStatus: 'NOT_REQUIRED',
      priceMinorSnapshot: 0,
      currency: 'INR',
    },
  });
  bookingId = booking.id;
});

after(async () => {
  await app?.close();
  if (owner) {
    const userIds = [superAdminId, adminId, enrolledStudentId, outsiderStudentId].filter(Boolean);
    if (createdSessionIds.length > 0) {
      await owner.notificationHookEvent.deleteMany({
        where: { entityId: { in: createdSessionIds } },
      });
      await owner.reminderPreference.deleteMany({
        where: { entityId: { in: createdSessionIds } },
      });
      await owner.liveSessionRegistration.deleteMany({
        where: { sessionId: { in: createdSessionIds } },
      });
      await owner.liveSessionParticipant.deleteMany({
        where: { sessionId: { in: createdSessionIds } },
      });
    }
    if (createdPaymentOrderIds.length > 0) {
      await owner.paymentOrder.deleteMany({ where: { id: { in: createdPaymentOrderIds } } });
    }
    if (createdSessionIds.length > 0) {
      await owner.liveSession.deleteMany({ where: { id: { in: createdSessionIds } } });
    }
    if (createdZoomMeetingIds.length > 0) {
      await owner.zoomWebhookEvent.deleteMany({
        where: { zoomMeetingId: { in: createdZoomMeetingIds } },
      });
    }
    if (bookingId) {
      await owner.booking.deleteMany({ where: { id: bookingId } });
    }
    if (serviceId) {
      await owner.consultationService.deleteMany({ where: { id: serviceId } });
    }
    if (userIds.length > 0) {
      await owner.enrollment.deleteMany({ where: { userId: { in: userIds } } });
      await owner.adminAuditLog.deleteMany({
        where: {
          OR: [
            { actorUserId: { in: userIds } },
            { targetId: { in: createdSessionIds } },
          ],
        },
      });
      await owner.user.deleteMany({ where: { id: { in: userIds } } });
    }
    if (courseId) await owner.course.deleteMany({ where: { id: courseId } });
    if (categoryId) await owner.category.deleteMany({ where: { id: categoryId } });
    await owner.$disconnect();
  }
  await runtime?.$disconnect();
});

test('Super Admin creates Zoom live session, prevents duplicate creation, enforces host RBAC, and protects startUrl', async () => {
  const startAt = new Date(Date.now() + 5 * 60_000).toISOString();

  // Normal user denied
  await request(server)
    .post('/api/v1/admin/live-sessions')
    .set('Authorization', `Bearer ${outsiderToken}`)
    .send({
      title: `${tag} Forbidden`,
      description: 'Denied',
      startAt,
      durationMinutes: 60,
      capacity: 50,
      accessType: 'FREE',
    })
    .expect(403);

  const createRes = await request(server)
    .post('/api/v1/admin/live-sessions')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({
      title: `${tag} Angel Healing Live`,
      description: 'Guided healing circle with Dr. Venktesh',
      thumbnailReference: 'https://cdn.example.test/angel.png',
      instructorName: 'Dr. Venktesh',
      startAt,
      timezone: 'Asia/Kolkata',
      durationMinutes: 60,
      capacity: 50,
      accessType: 'ENROLLMENT_RESTRICTED',
      courseId,
      publicationStatus: 'PUBLISHED',
      mediaProvider: 'zoom',
      createZoomMeeting: true,
    })
    .expect(201);

  const sessionId = createRes.body.id as string;
  createdSessionIds.push(sessionId);

  assert.ok(createRes.body.zoomMeetingId);
  assert.equal(createRes.body.timezone, 'Asia/Kolkata');
  assert.equal(createRes.body.hasZoomMeeting, true);
  assert.equal(createRes.body.hasStartUrl, true);
  assert.equal(createRes.body.zoomStartUrl, undefined);

  // Duplicate Zoom meeting creation rejected with 409 Conflict
  await request(server)
    .post(`/api/v1/admin/live-sessions/${sessionId}/zoom/create`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({})
    .expect(409);

  // Notification hook for announcement prepared
  const announceHooks = await runtime.notificationHookEvent.findMany({
    where: { entityId: sessionId, hookType: 'LIVE_SESSION_ANNOUNCEMENT' },
  });
  assert.equal(announceHooks.length, 1);
  assert.equal(announceHooks[0]!.status, 'PREPARED_NO_PROVIDER');

  // ADMIN without live_sessions:host_start cannot start meeting as host
  await request(server)
    .post(`/api/v1/admin/live-sessions/${sessionId}/start`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({})
    .expect(403);

  // SUPER_ADMIN can start meeting and receives startUrl cleanly
  const startRes = await request(server)
    .post(`/api/v1/admin/live-sessions/${sessionId}/start`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({})
    .expect(201);
  assert.ok(String(startRes.body.startUrl).includes('zak='));
  assert.equal(startRes.body.sessionStatus, 'LIVE');

  // Audit logs never expose host startUrl or zak token
  const auditLogs = await runtime.adminAuditLog.findMany({
    where: { targetId: sessionId },
  });
  assert.ok(auditLogs.length >= 2);
  assert.doesNotMatch(JSON.stringify(auditLogs), /secret_host_zak/);
});

test('Student eligibility and join endpoints enforce access rules and never leak host startUrl', async () => {
  const sessionId = createdSessionIds[0]!;

  // Public/student list & detail hide zoomStartUrl and zoomJoinUrl
  const listRes = await request(server)
    .get('/api/v1/live-sessions')
    .set('Authorization', `Bearer ${outsiderToken}`)
    .expect(200);
  const item = (listRes.body.items as Array<Record<string, unknown>>).find(
    (s) => s['id'] === sessionId,
  );
  assert.ok(item);
  assert.equal(item['zoomStartUrl'], undefined);
  assert.equal(item['zoomJoinUrl'], undefined);
  assert.equal(item['hasMeetingLink'], true);
  assert.equal(item['isEligible'], false);

  // Unenrolled outsider rejected on /join
  await request(server)
    .post(`/api/v1/live-sessions/${sessionId}/join`)
    .set('Authorization', `Bearer ${outsiderToken}`)
    .send({})
    .expect(403);

  // Unauthenticated rejected on /join
  await request(server)
    .post(`/api/v1/live-sessions/${sessionId}/join`)
    .send({})
    .expect(401);

  // Enrolled student succeeds on /join and receives embedded SDK credentials only (no raw joinUrl/startUrl)
  const joinRes = await request(server)
    .post(`/api/v1/live-sessions/${sessionId}/join`)
    .set('Authorization', `Bearer ${enrolledToken}`)
    .send({})
    .expect(201);
  assert.equal(joinRes.body.joinUrl, undefined);
  assert.equal(joinRes.body.zoomJoinUrl, undefined);
  assert.equal(joinRes.body.zoomStartUrl, undefined);
  assert.equal(joinRes.body.startUrl, undefined);
  assert.equal(joinRes.body.sdkAuth?.provider, 'zoom_meeting_sdk');
  assert.ok(typeof joinRes.body.sdkAuth?.sdkJwt === 'string' && joinRes.body.sdkAuth.sdkJwt.split('.').length === 3);
  assert.doesNotMatch(JSON.stringify(joinRes.body), /test_zoom_sdk_secret_value_32ch/);

  // Super Admin grants outsider explicit eligibility -> outsider can now join
  await request(server)
    .put(`/api/v1/admin/live-sessions/${sessionId}/participants`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({ userIds: [outsiderStudentId] })
    .expect(200);

  const grantedJoin = await request(server)
    .post(`/api/v1/live-sessions/${sessionId}/join`)
    .set('Authorization', `Bearer ${outsiderToken}`)
    .send({})
    .expect(201);
  assert.equal(grantedJoin.body.joinUrl, undefined);
  assert.equal(grantedJoin.body.sdkAuth?.provider, 'zoom_meeting_sdk');
  assert.ok(typeof grantedJoin.body.sdkAuth?.sdkJwt === 'string' && grantedJoin.body.sdkAuth.sdkJwt.split('.').length === 3);
});

test('Zoom webhook verifies signatures, handles duplicates, and syncs live session lifecycle', async () => {
  const startAt = new Date(Date.now() + 2 * 60 * 60_000).toISOString();
  const createRes = await request(server)
    .post('/api/v1/admin/live-sessions')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({
      title: `${tag} Webhook Sync Session`,
      description: 'Webhook lifecycle test',
      startAt,
      durationMinutes: 45,
      capacity: 30,
      accessType: 'FREE',
      publicationStatus: 'PUBLISHED',
      mediaProvider: 'zoom',
      createZoomMeeting: true,
    })
    .expect(201);

  const sessionId = createRes.body.id as string;
  const zoomMeetingId = createRes.body.zoomMeetingId as string;
  createdSessionIds.push(sessionId);

  // 1a. Unsigned CRC Challenge
  const crcRes = await request(server)
    .post('/api/v1/webhooks/zoom')
    .send({
      event: 'endpoint.url_validation',
      payload: { plainToken: 'crc_token_xyz' },
    })
    .expect(200);
  assert.equal(crcRes.body.plainToken, 'crc_token_xyz');
  assert.equal(
    crcRes.body.encryptedToken,
    createHmac('sha256', webhookSecret).update('crc_token_xyz').digest('hex'),
  );

  // 1b. Signed CRC Challenge (with x-zm-signature & x-zm-request-timestamp)
  const signedCrcRaw = JSON.stringify({
    event: 'endpoint.url_validation',
    event_ts: Date.now(),
    payload: { plainToken: 'qgg8vlvZRS6UYooatFL8Aw' },
  });
  const crcSig = signZoomWebhook(signedCrcRaw, webhookSecret);
  const signedCrcRes = await request(server)
    .post('/api/v1/webhooks/zoom')
    .set('Content-Type', 'application/json')
    .set('x-zm-request-timestamp', crcSig.timestamp)
    .set('x-zm-signature', crcSig.signature)
    .send(signedCrcRaw)
    .expect(200);
  assert.equal(signedCrcRes.body.plainToken, 'qgg8vlvZRS6UYooatFL8Aw');
  assert.equal(
    signedCrcRes.body.encryptedToken,
    createHmac('sha256', webhookSecret).update('qgg8vlvZRS6UYooatFL8Aw').digest('hex'),
  );

  // 1c. Invalid CRC signature and empty raw body rejected
  await request(server)
    .post('/api/v1/webhooks/zoom')
    .set('Content-Type', 'application/json')
    .set('x-zm-request-timestamp', crcSig.timestamp)
    .set('x-zm-signature', 'v0=badbadbad')
    .send(signedCrcRaw)
    .expect(401);

  await request(server)
    .post('/api/v1/webhooks/zoom')
    .set('Content-Type', 'application/json')
    .send('')
    .expect(400);

  // 2. Invalid signature, missing headers, and stale timestamp rejected
  await request(server)
    .post('/api/v1/webhooks/zoom')
    .set('x-zm-request-timestamp', String(Math.floor(Date.now() / 1000)))
    .set('x-zm-signature', 'v0=invalid')
    .send({ event: 'meeting.started', payload: { object: { id: zoomMeetingId } } })
    .expect(401);

  await request(server)
    .post('/api/v1/webhooks/zoom')
    .send({ event: 'meeting.started', payload: { object: { id: zoomMeetingId } } })
    .expect(401);

  const stalePayload = JSON.stringify({
    event: 'meeting.started',
    event_ts: Date.now(),
    payload: { object: { id: Number(zoomMeetingId) } },
  });
  const staleSig = signZoomWebhook(stalePayload, webhookSecret, Math.floor(Date.now() / 1000) - 600);
  await request(server)
    .post('/api/v1/webhooks/zoom')
    .set('Content-Type', 'application/json')
    .set('x-zm-request-timestamp', staleSig.timestamp)
    .set('x-zm-signature', staleSig.signature)
    .send(stalePayload)
    .expect(401);

  // 3. Pretty-printed raw request body verified strictly against raw bytes + parallel duplicate protection
  const startedPayload = `{\n  "event": "meeting.started",\n  "event_ts": ${Date.now()},\n  "payload": {\n    "object": { "id": ${Number(zoomMeetingId)}, "uuid": "uuid-started" }\n  }\n}`;
  const sig1 = signZoomWebhook(startedPayload, webhookSecret);

  const burst = await Promise.all(
    Array.from({ length: 4 }, (_, idx) => {
      const retrySig = signZoomWebhook(startedPayload, webhookSecret, Math.floor(Date.now() / 1000) + idx);
      return request(server)
        .post('/api/v1/webhooks/zoom')
        .set('Content-Type', 'application/json')
        .set('x-zm-request-timestamp', retrySig.timestamp)
        .set('x-zm-signature', retrySig.signature)
        .set('x-zm-trackingid', `trk-burst-${zoomMeetingId}-${idx}`)
        .send(startedPayload);
    }),
  );
  for (const res of burst) {
    assert.equal(res.status, 200);
  }
  assert.equal(burst.filter((r) => r.body.duplicate === false).length, 1);
  assert.equal(burst.filter((r) => r.body.duplicate === true).length, 3);

  const afterStart = await runtime.liveSession.findUniqueOrThrow({ where: { id: sessionId } });
  assert.equal(afterStart.sessionStatus, 'LIVE');
  assert.equal(afterStart.zoomMeetingStatus, 'STARTED');

  const storedStartEvents = await runtime.zoomWebhookEvent.findMany({
    where: { zoomMeetingId, eventType: 'meeting.started' },
  });
  assert.equal(storedStartEvents.length, 1);
  assert.equal(storedStartEvents[0]!.status, 'PROCESSED');
  assert.equal(storedStartEvents[0]!.attemptCount, 1);

  const whDup = await request(server)
    .post('/api/v1/webhooks/zoom')
    .set('Content-Type', 'application/json')
    .set('x-zm-request-timestamp', sig1.timestamp)
    .set('x-zm-signature', sig1.signature)
    .send(startedPayload)
    .expect(200);
  assert.equal(whDup.body.duplicate, true);

  // 4. meeting.ended transitions LIVE -> COMPLETED, and late out-of-order meeting.started cannot downgrade it
  const endedPayload = JSON.stringify({
    event: 'meeting.ended',
    event_ts: Date.now(),
    payload: { object: { id: Number(zoomMeetingId) } },
  });
  const sig2 = signZoomWebhook(endedPayload, webhookSecret);
  await request(server)
    .post('/api/v1/webhooks/zoom')
    .set('Content-Type', 'application/json')
    .set('x-zm-request-timestamp', sig2.timestamp)
    .set('x-zm-signature', sig2.signature)
    .send(endedPayload)
    .expect(200);

  const afterEnd = await runtime.liveSession.findUniqueOrThrow({ where: { id: sessionId } });
  assert.equal(afterEnd.sessionStatus, 'COMPLETED');
  assert.equal(afterEnd.zoomMeetingStatus, 'ENDED');

  const lateStartPayload = JSON.stringify({
    event: 'meeting.started',
    event_ts: Date.now() + 1,
    payload: { object: { id: Number(zoomMeetingId) } },
  });
  const sigLate = signZoomWebhook(lateStartPayload, webhookSecret);
  await request(server)
    .post('/api/v1/webhooks/zoom')
    .set('Content-Type', 'application/json')
    .set('x-zm-request-timestamp', sigLate.timestamp)
    .set('x-zm-signature', sigLate.signature)
    .send(lateStartPayload)
    .expect(200);

  const afterLate = await runtime.liveSession.findUniqueOrThrow({ where: { id: sessionId } });
  assert.equal(afterLate.sessionStatus, 'COMPLETED');
  assert.equal(afterLate.zoomMeetingStatus, 'ENDED');

  // 5. Durable worker recovers stale PROCESSING lock and retries RETRY_SCHEDULED webhook events
  const retryTargetRes = await request(server)
    .post('/api/v1/admin/live-sessions')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({
      title: `${tag} Worker Recovery Session`,
      description: 'Durable retry & stale lock test',
      startAt: new Date(Date.now() + 3 * 60 * 60_000).toISOString(),
      durationMinutes: 45,
      capacity: 25,
      accessType: 'FREE',
      publicationStatus: 'PUBLISHED',
      mediaProvider: 'zoom',
      createZoomMeeting: true,
    })
    .expect(201);
  const recoverySessionId = retryTargetRes.body.id as string;
  const recoveryMeetingId = retryTargetRes.body.zoomMeetingId as string;
  createdSessionIds.push(recoverySessionId);

  const staleEvent = await owner.zoomWebhookEvent.create({
    data: {
      eventId: `stale-${randomUUID()}`,
      eventType: 'meeting.started',
      payloadHash: randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, ''),
      zoomMeetingId: recoveryMeetingId,
      eventTimestamp: new Date(),
      payload: { event: 'meeting.started', event_ts: Date.now(), payload: { object: { id: Number(recoveryMeetingId) } } },
      status: 'PROCESSING',
      attemptCount: 1,
      maxAttempts: 5,
      lockedAt: new Date(Date.now() - 5 * 60_000),
      lockedBy: 'crashed-worker',
    },
  });

  const zoomSvc = app.get(ZoomService);
  const workerRes = await zoomSvc.runWebhookWorkerTick();
  assert.ok(workerRes.recovered >= 1);
  assert.ok(workerRes.processed >= 1);

  const recoveredSession = await runtime.liveSession.findUniqueOrThrow({ where: { id: recoverySessionId } });
  assert.equal(recoveredSession.sessionStatus, 'LIVE');
  const recoveredEvent = await runtime.zoomWebhookEvent.findUniqueOrThrow({ where: { id: staleEvent.id } });
  assert.equal(recoveredEvent.status, 'PROCESSED');
});

test('Reschedule, cancel, booking Zoom sync, and safe diagnostics work end-to-end', async () => {
  const initialStart = new Date(Date.now() + 24 * 60 * 60_000);
  const createRes = await request(server)
    .post('/api/v1/admin/live-sessions')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({
      title: `${tag} Reschedule Session`,
      description: 'Will be rescheduled and cancelled',
      startAt: initialStart.toISOString(),
      durationMinutes: 45,
      capacity: 25,
      accessType: 'FREE',
      publicationStatus: 'PUBLISHED',
      mediaProvider: 'zoom',
      createZoomMeeting: true,
    })
    .expect(201);
  const sessionId = createRes.body.id as string;
  createdSessionIds.push(sessionId);

  const newStart = new Date(Date.now() + 48 * 60 * 60_000);
  await request(server)
    .patch(`/api/v1/admin/live-sessions/${sessionId}`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({ startAt: newStart.toISOString(), durationMinutes: 60 })
    .expect(200);

  const rescheduleHooks = await runtime.notificationHookEvent.findMany({
    where: { entityId: sessionId, hookType: 'LIVE_SESSION_RESCHEDULED' },
  });
  assert.equal(rescheduleHooks.length, 1);

  await request(server)
    .post(`/api/v1/admin/live-sessions/${sessionId}/cancel`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({ reason: 'Schedule adjustment' })
    .expect(201);

  const cancelled = await runtime.liveSession.findUniqueOrThrow({ where: { id: sessionId } });
  assert.equal(cancelled.sessionStatus, 'CANCELLED');
  assert.equal(cancelled.zoomMeetingStatus, 'CANCELLED');

  const cancelHooks = await runtime.notificationHookEvent.findMany({
    where: { entityId: sessionId, hookType: 'LIVE_SESSION_CANCELLED' },
  });
  assert.equal(cancelHooks.length, 1);

  // Booking Zoom link + student join + host start + redaction on /bookings/me
  const bkZoom = await request(server)
    .post(`/api/v1/admin/bookings/${bookingId}/zoom/create`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({})
    .expect(201);
  assert.ok(bkZoom.body.zoomMeetingId);
  assert.equal(bkZoom.body.zoomStartUrl, undefined);

  const myBookings = await request(server)
    .get('/api/v1/bookings/me')
    .set('Authorization', `Bearer ${enrolledToken}`)
    .expect(200);
  const myBk = (myBookings.body.items as Array<Record<string, unknown>>).find(
    (b) => b['id'] === bookingId,
  );
  assert.ok(myBk);
  assert.equal(myBk['hasZoomMeeting'], true);
  assert.equal(myBk['zoomStartUrl'], undefined);
  assert.equal(myBk['zoomMeetingId'], undefined);
  assert.equal(myBk['zoomMeetingUuid'], undefined);
  assert.equal(myBk['zoomJoinUrl'], undefined);
  assert.equal(myBk['zoomPasscode'], undefined);

  const bkJoin = await request(server)
    .post(`/api/v1/bookings/${bookingId}/join`)
    .set('Authorization', `Bearer ${enrolledToken}`)
    .send({})
    .expect(201);
  assert.equal(bkJoin.body.joinUrl, undefined);
  assert.equal(bkJoin.body.sdkAuth?.provider, 'zoom_meeting_sdk');
  assert.ok(typeof bkJoin.body.sdkAuth?.sdkJwt === 'string' && bkJoin.body.sdkAuth.sdkJwt.split('.').length === 3);

  const bkStart = await request(server)
    .post(`/api/v1/admin/bookings/${bookingId}/start`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({})
    .expect(201);
  assert.ok(String(bkStart.body.startUrl).includes('zak='));

  // Diagnostics endpoint exposes safe status without credentials
  const diag = await request(server)
    .get('/api/v1/admin/troubleshooting/zoom')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .expect(200);
  assert.equal(diag.body.configuration.status, 'Healthy');
  assert.equal(diag.body.configuration.meetingSdkConfigured, true);
  assert.equal(diag.body.webhooks.configured, true);
  assert.ok(diag.body.webhooks.processedCount >= 3);
  assert.equal(diag.body.webhooks.pendingCount, 0);
  assert.equal(diag.body.webhooks.failedCount, 0);
  assert.doesNotMatch(
    JSON.stringify(diag.body),
    new RegExp(`test_zoom_client_secret_value|test_zoom_sdk_secret_value_32ch|${webhookSecret}`),
  );
});
