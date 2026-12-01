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
import { AuditService } from '../src/admin/audit.service.js';
import { NotificationHooksService } from '../src/notifications/notification-hooks.service.js';
import { LiveService } from '../src/live/live.service.js';
import { ZOOM_HTTP_TRANSPORT, ZoomService, type ZoomHttpTransport } from '../src/zoom/zoom.service.js';
import { RAZORPAY_CLIENT_FACTORY, type RazorpayClientFactory } from '../src/payments/provider.js';

const SANDBOX_KEY_ID = 'rzp_test_Phase43Key1';
const SANDBOX_KEY_SECRET = 'phase43_rzp_secret_value_12345';
const SANDBOX_WEBHOOK_SECRET = 'phase43_rzp_whsec_value_67890';
const SDK_KEY = 'phase43_zoom_sdk_key';
const SDK_SECRET = 'phase43_zoom_sdk_secret_do_not_expose';

let owner: PrismaService;
let runtime: PrismaService;
let app: INestApplication;
let server: Server;

const tag = `p43-${randomUUID().slice(0, 8)}`;
const superAdminPhone = `+919${randomInt(100000000, 999999999)}`;
const enrolledPhone = `+918${randomInt(100000000, 999999999)}`;
const outsiderPhone = `+917${randomInt(100000000, 999999999)}`;

let superAdminId = '';
let enrolledId = '';
let outsiderId = '';
let superAdminToken = '';
let enrolledToken = '';
let outsiderToken = '';
let categoryId = '';
let courseId = '';
let freeServiceId = '';
let paidServiceId = '';
const createdSessionIds: string[] = [];
const createdBookingIds: string[] = [];

let simulateOrderCreateFailure = false;
let simulateFetchWrongAmount = false;
let seq = 1;

before(async () => {
  const env = dotenv.parse(readFileSync('.env'));
  const migration = dotenv.parse(readFileSync('.env.migration'));
  Object.assign(process.env, {
    NODE_ENV: 'test',
    PORT: '3000',
    DATABASE_URL: env['DATABASE_URL'],
    CORS_ALLOWED_ORIGINS: 'http://127.0.0.1:4173',
    ADMIN_RECENT_AUTH_MINUTES: '15',
    PAYMENTS_ENABLED: 'true',
    PAYMENT_PROVIDER: 'razorpay-test',
    RAZORPAY_KEY_ID: SANDBOX_KEY_ID,
    RAZORPAY_KEY_SECRET: SANDBOX_KEY_SECRET,
    RAZORPAY_WEBHOOK_SECRET: SANDBOX_WEBHOOK_SECRET,
    ZOOM_ENABLED: 'true',
    ZOOM_ACCOUNT_ID: 'p43_acct',
    ZOOM_CLIENT_ID: 'p43_cid',
    ZOOM_CLIENT_SECRET: 'p43_csec_hidden',
    ZOOM_HOST_USER_ID: 'coach@example.com',
    ZOOM_WEBHOOK_SECRET: 'p43_whsec',
    ZOOM_MEETING_SDK_KEY: SDK_KEY,
    ZOOM_MEETING_SDK_SECRET: SDK_SECRET,
  });

  owner = new PrismaService(new ConfigService({ DATABASE_URL: migration['MIGRATION_DATABASE_URL'] }));
  runtime = new PrismaService(new ConfigService({ DATABASE_URL: env['DATABASE_URL'] }));

  const zoomTransport: ZoomHttpTransport = async (url) => {
    if (url.startsWith('https://zoom.us/oauth/token')) {
      return new Response(JSON.stringify({ access_token: 'mock_tok', expires_in: 3600 }), { status: 200 });
    }
    if (url.includes('/meetings')) {
      const n = 990000000 + seq++;
      return new Response(
        JSON.stringify({
          id: n,
          uuid: `uuid-${n}`,
          host_id: 'coach@example.com',
          topic: 'Heal Daily',
          start_time: new Date().toISOString(),
          duration: 60,
          timezone: 'Asia/Kolkata',
          status: 'waiting',
          join_url: `https://zoom.us/j/${n}?pwd=encrypted_url_pwd`,
          start_url: `https://zoom.us/s/${n}?zak=host_secret_zak`,
          password: '551199',
        }),
        { status: 201 },
      );
    }
    return new Response(null, { status: 204 });
  };

  const razorpayFactory: RazorpayClientFactory = () => ({
    orders: {
      async create() {
        if (simulateOrderCreateFailure) {
          throw new Error('upstream gateway 502 error');
        }
        return { id: `order_P43Test${seq++}` };
      },
    },
    payments: {
      async fetch(paymentId: string) {
        return {
          id: paymentId,
          order_id: 'order_P43Test2',
          amount: simulateFetchWrongAmount ? 999 : 149900,
          currency: 'INR',
          status: 'captured',
          captured: true,
        };
      },
    },
  });

  const { AppModule } = await import('../src/app.module.js');
  const mod = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(PrismaService)
    .useValue(runtime)
    .overrideProvider(ZOOM_HTTP_TRANSPORT)
    .useValue(zoomTransport)
    .overrideProvider(RAZORPAY_CLIENT_FACTORY)
    .useValue(razorpayFactory)
    .compile();

  app = mod.createNestApplication({ rawBody: true, logger: false });
  configureHttp(app, () => {});
  await app.listen(0, '127.0.0.1');
  server = app.getHttpServer() as Server;

  superAdminId = (
    await provisionSuperAdmin(runtime, {
      phone: superAdminPhone,
      name: `${tag} Admin`,
      confirmOwnerAuthorization: true,
    })
  ).userId;

  const [enrolled, outsider] = await Promise.all([
    owner.user.create({
      data: { phone: enrolledPhone, role: 'USER', status: 'ACTIVE', profile: { create: { name: 'Aarav' } } },
    }),
    owner.user.create({
      data: { phone: outsiderPhone, role: 'USER', status: 'ACTIVE', profile: { create: { name: 'Meera' } } },
    }),
  ]);
  enrolledId = enrolled.id;
  outsiderId = outsider.id;

  const sessions = app.get(SessionService);
  superAdminToken = (await sessions.createSession(superAdminId)).token;
  enrolledToken = (await sessions.createSession(enrolledId)).token;
  outsiderToken = (await sessions.createSession(outsiderId)).token;

  categoryId = (
    await owner.category.create({
      data: { name: `${tag} Cat`, slug: `${tag}-cat`, description: 'Cat' },
    })
  ).id;

  courseId = (
    await owner.course.create({
      data: {
        categoryId,
        title: `${tag} Course`,
        slug: `${tag}-course`,
        shortDescription: 'Short',
        fullDescription: 'Full',
        instructorName: 'Dr. Venktesh',
        priceMinor: 0,
        durationSeconds: 300,
        visibility: 'PUBLIC',
        publicationStatus: 'PUBLISHED',
      },
    })
  ).id;

  await owner.enrollment.create({
    data: { userId: enrolledId, courseId, enrollmentStatus: 'ACTIVE', accessSource: 'FREE' },
  });

  freeServiceId = (
    await owner.consultationService.create({
      data: {
        title: `${tag} Free Consultation`,
        slug: `${tag}-free-cons`,
        description: 'Consultation',
        durationMinutes: 45,
        priceMinor: 0,
        isActive: true,
      },
    })
  ).id;

  paidServiceId = (
    await owner.consultationService.create({
      data: {
        title: `${tag} Paid Consultation`,
        slug: `${tag}-paid-cons`,
        description: 'Paid consultation',
        durationMinutes: 60,
        priceMinor: 149900,
        currency: 'INR',
        isActive: true,
      },
    })
  ).id;
});

after(async () => {
  await app?.close();
  if (owner) {
    if (createdSessionIds.length) {
      await owner.notificationHookEvent.deleteMany({ where: { entityId: { in: createdSessionIds } } });
      await owner.reminderPreference.deleteMany({ where: { entityId: { in: createdSessionIds } } });
      await owner.liveSessionRegistration.deleteMany({ where: { sessionId: { in: createdSessionIds } } });
      await owner.liveSessionParticipant.deleteMany({ where: { sessionId: { in: createdSessionIds } } });
      await owner.liveSession.deleteMany({ where: { id: { in: createdSessionIds } } });
    }
    if (createdBookingIds.length) {
      await owner.paymentTransaction.deleteMany({
        where: { order: { bookingId: { in: createdBookingIds } } },
      });
      await owner.paymentOrder.deleteMany({ where: { bookingId: { in: createdBookingIds } } });
      await owner.notificationHookEvent.deleteMany({ where: { entityId: { in: createdBookingIds } } });
      await owner.reminderPreference.deleteMany({ where: { entityId: { in: createdBookingIds } } });
      await owner.booking.deleteMany({ where: { id: { in: createdBookingIds } } });
    }
    if (freeServiceId || paidServiceId) {
      await owner.consultationService.deleteMany({
        where: { id: { in: [freeServiceId, paidServiceId].filter(Boolean) } },
      });
    }
    if (courseId) {
      await owner.enrollment.deleteMany({ where: { courseId } });
      await owner.course.deleteMany({ where: { id: courseId } });
    }
    if (categoryId) {
      await owner.category.deleteMany({ where: { id: categoryId } });
    }
    const uids = [superAdminId, enrolledId, outsiderId].filter(Boolean);
    if (uids.length) {
      await owner.adminAuditLog.deleteMany({ where: { actorUserId: { in: uids } } });
      await owner.user.deleteMany({ where: { id: { in: uids } } });
    }
    await owner.$disconnect();
  }
  await runtime?.$disconnect();
});

test('configurable live branding stays scoped per session and Zoom user APIs enforce privacy + embedded SDK JWT', async () => {
  const startAt = new Date(Date.now() + 5 * 60_000).toISOString();

  const brandedRes = await request(server)
    .post('/api/v1/admin/live-sessions')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({
      title: 'Heal Daily',
      coachSubtitle: 'Coach Dr.Venktesh – Spiritual Angel Healer',
      joiningNote: 'Must join at 5',
      description: 'Daily group healing circle',
      instructorName: 'Dr. Venktesh',
      startAt,
      timezone: 'Asia/Kolkata',
      durationMinutes: 60,
      capacity: 100,
      accessType: 'ENROLLMENT_RESTRICTED',
      courseId,
      publicationStatus: 'PUBLISHED',
      createZoomMeeting: true,
    })
    .expect(201);
  createdSessionIds.push(brandedRes.body.id as string);

  const unrelatedRes = await request(server)
    .post('/api/v1/admin/live-sessions')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({
      title: `${tag} Unrelated Meditation`,
      description: 'Evening breathwork',
      instructorName: 'Guest Healer',
      startAt,
      timezone: 'Asia/Kolkata',
      durationMinutes: 45,
      capacity: 50,
      accessType: 'FREE',
      publicationStatus: 'PUBLISHED',
      createZoomMeeting: false,
    })
    .expect(201);
  createdSessionIds.push(unrelatedRes.body.id as string);

  const listRes = await request(server)
    .get('/api/v1/live-sessions')
    .set('Authorization', `Bearer ${enrolledToken}`)
    .expect(200);

  const items = listRes.body.items as Array<Record<string, unknown>>;
  const branded = items.find((i) => i['id'] === brandedRes.body.id);
  const unrelated = items.find((i) => i['id'] === unrelatedRes.body.id);
  assert.ok(branded && unrelated);
  assert.equal(branded['coachSubtitle'], 'Coach Dr.Venktesh – Spiritual Angel Healer');
  assert.equal(branded['joiningNote'], 'Must join at 5');
  assert.equal(unrelated['coachSubtitle'], null);
  assert.equal(unrelated['joiningNote'], null);
  assert.equal(branded['zoomMeetingId'], undefined);
  assert.equal(branded['zoomPasscode'], undefined);
  assert.equal(branded['zoomJoinUrl'], undefined);
  assert.equal(branded['zoomStartUrl'], undefined);

  // Access control still blocks non-enrolled student
  await request(server)
    .post(`/api/v1/live-sessions/${brandedRes.body.id}/join`)
    .set('Authorization', `Bearer ${outsiderToken}`)
    .send({})
    .expect(403);

  // Enrolled student receives short-lived participant Meeting SDK JWT with no raw URL or secret
  const joinRes = await request(server)
    .post(`/api/v1/live-sessions/${brandedRes.body.id}/join`)
    .set('Authorization', `Bearer ${enrolledToken}`)
    .send({})
    .expect(201);
  assert.equal(joinRes.body.joinUrl, undefined);
  assert.equal(joinRes.body.zoomStartUrl, undefined);
  assert.equal(joinRes.body.startUrl, undefined);
  assert.doesNotMatch(JSON.stringify(joinRes.body), new RegExp(`${SDK_SECRET}|host_secret_zak`));
  assert.equal(joinRes.body.sdkAuth?.provider, 'zoom_meeting_sdk');
  assert.equal(joinRes.body.sdkAuth?.displayName, 'Aarav');
  assert.equal(joinRes.body.sdkAuth?.customMeetingTitle, 'Heal Daily');

  const claims = JSON.parse(
    Buffer.from(String(joinRes.body.sdkAuth.sdkJwt).split('.')[1]!, 'base64url').toString('utf8'),
  ) as Record<string, unknown>;
  assert.equal(claims['role'], 0);

  // Missing Meeting SDK key/secret fails closed with structured ZOOM_SDK_NOT_CONFIGURED
  const savedKey = process.env['ZOOM_MEETING_SDK_KEY'];
  const savedSecret = process.env['ZOOM_MEETING_SDK_SECRET'];
  process.env['ZOOM_MEETING_SDK_KEY'] = '';
  process.env['ZOOM_MEETING_SDK_SECRET'] = '';
  try {
    const unconfiguredZoom = new ZoomService(
      runtime,
      new ConfigService({ ZOOM_ENABLED: 'true' }),
      app.get(AuditService),
      app.get(NotificationHooksService),
    );
    const unconfiguredLive = new LiveService(
      runtime,
      app.get(NotificationHooksService),
      unconfiguredZoom,
    );
    await assert.rejects(
      () => unconfiguredLive.joinSession(enrolledId, String(brandedRes.body.id)),
      (err: unknown) => {
        if (!(err instanceof Error) || !('getResponse' in err)) return false;
        const resp = (err as { getResponse: () => unknown }).getResponse();
        return typeof resp === 'object' && resp !== null && (resp as Record<string, unknown>)['code'] === 'ZOOM_SDK_NOT_CONFIGURED';
      },
    );
  } finally {
    process.env['ZOOM_MEETING_SDK_KEY'] = savedKey;
    process.env['ZOOM_MEETING_SDK_SECRET'] = savedSecret;
  }

  // Booking privacy check: user booking detail hides meetingId / passcode / joinUrl / startUrl
  const bk = await owner.booking.create({
    data: {
      userId: enrolledId,
      consultationServiceId: freeServiceId,
      startAt: new Date(Date.now() + 20 * 60_000),
      endAt: new Date(Date.now() + 65 * 60_000),
      status: 'CONFIRMED',
      paymentStatus: 'NOT_REQUIRED',
      priceMinorSnapshot: 0,
      currency: 'INR',
      zoomMeetingId: `99112233${seq}`,
      zoomMeetingUuid: 'bk-uuid-1',
      zoomJoinUrl: 'https://zoom.us/j/99112233',
      zoomStartUrl: 'https://zoom.us/s/99112233?zak=secret',
      zoomPasscode: '987654',
    },
  });
  createdBookingIds.push(bk.id);

  const bkDetail = await request(server)
    .get(`/api/v1/bookings/${bk.id}`)
    .set('Authorization', `Bearer ${enrolledToken}`)
    .expect(200);
  assert.equal(bkDetail.body.hasZoomMeeting, true);
  assert.equal(bkDetail.body.zoomMeetingId, undefined);
  assert.equal(bkDetail.body.zoomPasscode, undefined);
  assert.equal(bkDetail.body.zoomJoinUrl, undefined);
  assert.equal(bkDetail.body.zoomStartUrl, undefined);
});

test('Razorpay failed order creation cleans up unprovisioned orphan lock so retries succeed safely, and invalid checks stay unpaid', async () => {
  const bk = await owner.booking.create({
    data: {
      userId: enrolledId,
      consultationServiceId: paidServiceId,
      startAt: new Date(Date.now() + 3 * 60 * 60_000),
      endAt: new Date(Date.now() + 4 * 60 * 60_000),
      status: 'PENDING_PAYMENT',
      paymentStatus: 'PENDING',
      priceMinorSnapshot: 149900,
      currency: 'INR',
      expiresAt: new Date(Date.now() + 15 * 60_000),
    },
  });
  createdBookingIds.push(bk.id);

  // Attempt 1 fails in Razorpay order creation -> returns safe 503 code & marks unprovisioned order FAILED
  simulateOrderCreateFailure = true;
  const firstAttempt = await request(server)
    .post('/api/v1/payments/orders')
    .set('Authorization', `Bearer ${enrolledToken}`)
    .send({ bookingId: bk.id, idempotencyKey: `chk_${bk.id.slice(0, 18)}_1` })
    .expect(503);
  assert.equal(firstAttempt.body.code, 'PAYMENT_GATEWAY_UNAVAILABLE');

  // Attempt 2 retries with incremented key on the SAME booking -> succeeds instead of permanent 409 lock!
  simulateOrderCreateFailure = false;
  const retryAttempt = await request(server)
    .post('/api/v1/payments/orders')
    .set('Authorization', `Bearer ${enrolledToken}`)
    .send({ bookingId: bk.id, idempotencyKey: `chk_${bk.id.slice(0, 18)}_2` })
    .expect(201);
  assert.ok(String(retryAttempt.body.providerOrderId).startsWith('order_'));

  // Bad signature returns PAYMENT_SIGNATURE_INVALID and does NOT mark booking paid
  const badSig = await request(server)
    .post(`/api/v1/payments/orders/${retryAttempt.body.id}/verify`)
    .set('Authorization', `Bearer ${enrolledToken}`)
    .send({ paymentId: 'pay_BadSig43', signature: '0'.repeat(64) })
    .expect(403);
  assert.equal(badSig.body.code, 'PAYMENT_SIGNATURE_INVALID');

  // Valid signature but mismatched gateway amount returns PAYMENT_AMOUNT_MISMATCH and keeps booking PENDING_PAYMENT
  simulateFetchWrongAmount = true;
  const providerOrderId = String(retryAttempt.body.providerOrderId);
  const validSig = createHmac('sha256', SANDBOX_KEY_SECRET)
    .update(`${providerOrderId}|pay_BadAmt43`)
    .digest('hex');
  const amtMismatch = await request(server)
    .post(`/api/v1/payments/orders/${retryAttempt.body.id}/verify`)
    .set('Authorization', `Bearer ${enrolledToken}`)
    .send({ paymentId: 'pay_BadAmt43', signature: validSig })
    .expect(403);
  assert.equal(amtMismatch.body.code, 'PAYMENT_AMOUNT_MISMATCH');
  simulateFetchWrongAmount = false;

  const unchanged = await owner.booking.findUniqueOrThrow({ where: { id: bk.id } });
  assert.equal(unchanged.status, 'PENDING_PAYMENT');
  assert.equal(unchanged.paymentStatus, 'PENDING');
});
