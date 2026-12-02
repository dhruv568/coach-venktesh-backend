import 'reflect-metadata';
import { existsSync, readFileSync } from 'node:fs';
import { createHmac, randomInt, randomUUID } from 'node:crypto';
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import dotenv from 'dotenv';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { ForbiddenException, type INestApplication } from '@nestjs/common';
import type { Server } from 'node:http';
import request from 'supertest';
import { PrismaService } from '../src/database/prisma.service.js';
import { SessionService } from '../src/auth/services/session.service.js';
import { AvailabilityService } from '../src/bookings/availability.service.js';
import { configureHttp } from '../src/common/http.js';
import { PaymentsService } from '../src/payments/payments.service.js';
import {
  RAZORPAY_CLIENT_FACTORY,
  type RazorpayClientFactory,
} from '../src/payments/provider.js';

const SANDBOX_KEY_ID = 'rzp_test_phase46Regress01';
const SANDBOX_KEY_SECRET = 'sandbox_phase46_secret_only';
const SANDBOX_WEBHOOK_SECRET = 'sandbox_phase46_webhook_secret';

let owner: PrismaService;
let runtime: PrismaService;
let app: INestApplication;
let server: Server;

let superAdminId: string;
let superAdminToken: string;
let userAId: string;
let userBId: string;
let userCId: string;
let tokenA: string;
let tokenB: string;
let tokenC: string;

let categoryId: string;
let paidCourseId: string;
let paidLessonId: string;
let paidLiveSessionId: string;
let freeLiveSessionId: string;
let serviceId: string;

const createdUserIds: string[] = [];
const createdBookingIds: string[] = [];
const createdWebhookEventIds: string[] = [];
const envBackup: Record<string, string | undefined> = {};

let razorpayOrderCreateCalls = 0;
const remotePayments = new Map<
  string,
  {
    id: string;
    order_id: string | null;
    amount: number;
    currency: string;
    status: string;
    captured?: boolean;
    refund_status?: string | null;
    amount_refunded?: number | null;
  }
>();
const remoteRefunds = new Map<
  string,
  {
    id: string;
    payment_id: string;
    amount: number;
    currency: string;
    status: string;
  }
>();

function setEnv(values: Record<string, string | undefined>) {
  for (const [k, v] of Object.entries(values)) {
    if (!(k in envBackup)) envBackup[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

function signCheckout(orderId: string, paymentId: string, secret = SANDBOX_KEY_SECRET): string {
  return createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex');
}

function signWebhook(rawBody: string, secret = SANDBOX_WEBHOOK_SECRET): string {
  return createHmac('sha256', secret).update(Buffer.from(rawBody, 'utf8')).digest('hex');
}

const auth = (token: string) => `Bearer ${token}`;

before(async () => {
  const env = dotenv.parse(readFileSync('.env'));
  const migrationEnv = existsSync('.env.migration')
    ? dotenv.parse(readFileSync('.env.migration'))
    : {};
  const migrationUrl =
    migrationEnv['MIGRATION_DATABASE_URL'] ?? process.env['MIGRATION_DATABASE_URL'];
  const runtimeUrl = env['DATABASE_URL'];
  assert.ok(runtimeUrl && migrationUrl, 'Local integration database credentials required');
  for (const raw of [runtimeUrl, migrationUrl]) {
    const parsed = new URL(raw);
    assert.ok(
      ['127.0.0.1', 'localhost'].includes(parsed.hostname) &&
        /_(dev|test)$/.test(parsed.pathname),
      'Refusing non-local database target',
    );
  }

  setEnv({
    NODE_ENV: 'test',
    PORT: '3000',
    DATABASE_URL: runtimeUrl,
    CORS_ALLOWED_ORIGINS: '',
    FIREBASE_ENABLED: 'false',
    PAYMENT_PROVIDER: 'razorpay-test',
    PAYMENTS_ENABLED: 'true',
    DISTRIBUTION_CHANNEL: 'direct_apk',
    STORE_BILLING_ENABLED: 'false',
    RAZORPAY_KEY_ID: SANDBOX_KEY_ID,
    RAZORPAY_KEY_SECRET: SANDBOX_KEY_SECRET,
    RAZORPAY_WEBHOOK_SECRET: SANDBOX_WEBHOOK_SECRET,
    RECEIPT_TAX_INFORMATION: 'Coach Dr.Venktesh Direct APK Receipt',
  });

  owner = new PrismaService(new ConfigService({ DATABASE_URL: migrationUrl }));
  runtime = new PrismaService(new ConfigService({ DATABASE_URL: runtimeUrl }));

  const tag = `phase46-${randomUUID()}`;
  const adminPhone = `+9198${randomInt(10000000, 99999999)}`;
  const phoneA = `+9197${randomInt(10000000, 99999999)}`;
  const phoneB = `+9196${randomInt(10000000, 99999999)}`;
  const phoneC = `+9195${randomInt(10000000, 99999999)}`;

  const [adminUser, uA, uB, uC] = await Promise.all([
    owner.user.create({
      data: {
        phone: adminPhone,
        role: 'SUPER_ADMIN',
        status: 'ACTIVE',
        profile: { create: { name: 'Phase46 Admin', notificationsEnabled: true } },
      },
    }),
    owner.user.create({
      data: {
        phone: phoneA,
        status: 'ACTIVE',
        profile: { create: { name: 'Student Alpha', notificationsEnabled: true } },
      },
    }),
    owner.user.create({
      data: {
        phone: phoneB,
        status: 'ACTIVE',
        profile: { create: { name: 'Student Beta', notificationsEnabled: true } },
      },
    }),
    owner.user.create({
      data: {
        phone: phoneC,
        status: 'ACTIVE',
        profile: { create: { name: 'Student Gamma', notificationsEnabled: true } },
      },
    }),
  ]);
  superAdminId = adminUser.id;
  userAId = uA.id;
  userBId = uB.id;
  userCId = uC.id;
  createdUserIds.push(superAdminId, userAId, userBId, userCId);

  const cat = await owner.category.create({
    data: {
      id: randomUUID(),
      slug: `${tag}-cat`,
      name: `${tag} Category`,
      description: 'Phase 46 integration test category',
      isActive: true,
    },
  });
  categoryId = cat.id;

  const course = await owner.course.create({
    data: {
      id: randomUUID(),
      categoryId,
      slug: `${tag}-course`,
      title: `${tag} Paid Course`,
      shortDescription: 'Paid Angel Healing Mastery course',
      fullDescription: 'Full paid course for Phase 46 Razorpay tests',
      instructorName: 'Coach Dr.Venktesh',
      priceMinor: 149900,
      currency: 'INR',
      validityDays: 30,
      durationSeconds: 3600,
      publicationStatus: 'PUBLISHED',
    },
  });
  paidCourseId = course.id;

  const lesson = await owner.lesson.create({
    data: {
      id: randomUUID(),
      courseId: paidCourseId,
      title: 'Paid Lesson 1',
      description: 'Protected lesson content',
      displayOrder: 0,
      durationSeconds: 600,
      publicationStatus: 'PUBLISHED',
      mediaReference: 'PRIVATE_MUX_PLAYBACK_P46',
      isPreview: false,
    },
  });
  paidLessonId = lesson.id;

  const now = Date.now();
  const futureStart = new Date(now + 48 * 60 * 60 * 1000);
  const futureStart2 = new Date(now + 72 * 60 * 60 * 1000);

  const paidSession = await owner.liveSession.create({
    data: {
      id: randomUUID(),
      slug: `${tag}-paid-live`,
      title: `${tag} Paid Live Healing Circle`,
      description: 'Paid live session for seat capacity and Razorpay verification',
      instructorName: 'Coach Dr.Venktesh',
      startAt: futureStart,
      endAt: new Date(futureStart.getTime() + 60 * 60 * 1000),
      durationMinutes: 60,
      capacity: 2,
      accessType: 'PAID',
      priceMinor: 49900,
      currency: 'INR',
      sessionStatus: 'SCHEDULED',
      publicationStatus: 'PUBLISHED',
    },
  });
  paidLiveSessionId = paidSession.id;

  const freeSession = await owner.liveSession.create({
    data: {
      id: randomUUID(),
      slug: `${tag}-free-live`,
      title: `${tag} Free Live Session`,
      description: 'Free session',
      instructorName: 'Coach Dr.Venktesh',
      startAt: futureStart2,
      endAt: new Date(futureStart2.getTime() + 45 * 60 * 1000),
      durationMinutes: 45,
      capacity: 10,
      accessType: 'FREE',
      priceMinor: 0,
      currency: 'INR',
      sessionStatus: 'SCHEDULED',
      publicationStatus: 'PUBLISHED',
    },
  });
  freeLiveSessionId = freeSession.id;

  const svc = await owner.consultationService.create({
    data: {
      slug: `${tag}-consult`,
      title: `${tag} Consultation`,
      description: 'Regression consultation',
      durationMinutes: 60,
      priceMinor: 75000,
      currency: 'INR',
      isActive: true,
    },
  });
  serviceId = svc.id;
  for (let day = 0; day <= 6; day++) {
    await owner.availabilityRule.create({
      data: {
        serviceId,
        dayOfWeek: day,
        startTime: '09:00',
        endTime: '18:00',
        slotDurationMinutes: 60,
        isActive: true,
        timezone: 'Asia/Kolkata',
      },
    });
  }

  const mockFactory: RazorpayClientFactory = () => ({
    orders: {
      create: async () => {
        razorpayOrderCreateCalls += 1;
        return { id: `order_p46${randomUUID().replaceAll('-', '').slice(0, 12)}` };
      },
    },
    payments: {
      fetch: async (paymentId) => {
        const rec = remotePayments.get(paymentId);
        if (!rec) throw new Error(`Missing mock payment ${paymentId}`);
        return rec;
      },
    },
    refunds: {
      fetch: async (refundId) => {
        const rec = remoteRefunds.get(refundId);
        if (!rec) throw new Error(`Missing mock refund ${refundId}`);
        return rec;
      },
    },
  });

  const { AppModule } = await import('../src/app.module.js');
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(PrismaService)
    .useValue(runtime)
    .overrideProvider(RAZORPAY_CLIENT_FACTORY)
    .useValue(mockFactory)
    .compile();

  app = moduleRef.createNestApplication({ logger: false, rawBody: true });
  configureHttp(app, () => {});
  await app.listen(0, '127.0.0.1');
  server = app.getHttpServer() as Server;

  const sessions = app.get(SessionService);
  superAdminToken = (await sessions.createSession(superAdminId)).token;
  tokenA = (await sessions.createSession(userAId)).token;
  tokenB = (await sessions.createSession(userBId)).token;
  tokenC = (await sessions.createSession(userCId)).token;
});

after(async () => {
  await app?.close();
  if (owner) {
    if (createdWebhookEventIds.length) {
      await owner.paymentWebhookEvent.deleteMany({
        where: { eventId: { in: createdWebhookEventIds } },
      });
    }
    if (createdUserIds.length) {
      await owner.systemOperationEvent.deleteMany({
        where: { operationName: { in: ['RAZORPAY_DUPLICATE_CAPTURE', 'RECONCILE_VERIFIED_ENROLLMENTS'] } },
      });
      await owner.paymentRefund.deleteMany({
        where: { transaction: { order: { userId: { in: createdUserIds } } } },
      });
      await owner.purchaseReceipt.deleteMany({
        where: { order: { userId: { in: createdUserIds } } },
      });
      await owner.paymentTransaction.deleteMany({
        where: { order: { userId: { in: createdUserIds } } },
      });
      await owner.seatReservation.deleteMany({
        where: { userId: { in: createdUserIds } },
      });
      await owner.liveSessionRegistration.deleteMany({
        where: { userId: { in: createdUserIds } },
      });
      await owner.enrollment.deleteMany({
        where: { userId: { in: createdUserIds } },
      });
      await owner.paymentOrder.deleteMany({
        where: { userId: { in: createdUserIds } },
      });
      await owner.notificationHookEvent.deleteMany({
        where: {
          entityId: {
            in: [paidCourseId, paidLiveSessionId, ...createdBookingIds].filter(Boolean),
          },
        },
      });
      await owner.reminderPreference.deleteMany({
        where: { userId: { in: createdUserIds } },
      });
    }
    if (createdBookingIds.length) {
      await owner.booking.deleteMany({ where: { id: { in: createdBookingIds } } });
    }
    await owner.liveSession.deleteMany({
      where: { id: { in: [paidLiveSessionId, freeLiveSessionId].filter(Boolean) } },
    });
    if (paidLessonId) {
      await owner.lesson.deleteMany({ where: { id: paidLessonId } });
    }
    if (paidCourseId) {
      await owner.course.deleteMany({ where: { id: paidCourseId } });
    }
    if (categoryId) {
      await owner.category.deleteMany({ where: { id: categoryId } });
    }
    if (serviceId) {
      await owner.availabilityRule.deleteMany({ where: { serviceId } });
      await owner.consultationService.deleteMany({ where: { id: serviceId } });
    }
    if (createdUserIds.length) {
      await owner.adminAuditLog.deleteMany({
        where: { actorUserId: { in: createdUserIds } },
      });
      await owner.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    await owner.$disconnect();
  }
  await runtime?.$disconnect();
  for (const [k, v] of Object.entries(envBackup)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

test('capabilities and distribution-channel policy allow digital Razorpay only on direct_apk while preserving store rules', async () => {
  const capRes = await request(server)
    .get('/api/v1/payments/capabilities')
    .set('Authorization', auth(tokenA))
    .expect(200);
  assert.equal(capRes.body.enabled, true);
  assert.equal(capRes.body.provider, 'razorpay-test');
  assert.equal(capRes.body.currency, 'INR');
  assert.equal(capRes.body.distributionChannel, 'direct_apk');
  assert.equal(capRes.body.directApkDigitalCheckoutEnabled, true);
  assert.equal(capRes.body.storeBillingEnabled, false);
  assert.deepEqual(capRes.body.supportedPurposes, ['BOOKING', 'COURSE', 'LIVE_SESSION']);
  assert.doesNotMatch(
    JSON.stringify(capRes.body),
    new RegExp(`${SANDBOX_KEY_SECRET}|${SANDBOX_WEBHOOK_SECRET}`),
  );

  // Client claiming store distribution channel cannot trigger Razorpay for digital items
  for (const storeChannel of ['google_play', 'app_store'] as const) {
    const blockedCourse = await request(server)
      .post('/api/v1/payments/orders')
      .set('Authorization', auth(tokenA))
      .send({
        purpose: 'COURSE',
        courseId: paidCourseId,
        idempotencyKey: `blk-crs-${storeChannel}`,
        distributionChannel: storeChannel,
      })
      .expect(403);
    assert.equal(blockedCourse.body.code, 'PAYMENT_CHANNEL_RESTRICTED');

    const blockedLive = await request(server)
      .post('/api/v1/payments/orders')
      .set('Authorization', auth(tokenA))
      .send({
        purpose: 'LIVE_SESSION',
        liveSessionId: paidLiveSessionId,
        idempotencyKey: `blk-live-${storeChannel}`,
        distributionChannel: storeChannel,
      })
      .expect(403);
    assert.equal(blockedLive.body.code, 'PAYMENT_CHANNEL_RESTRICTED');
  }

  // Server DISTRIBUTION_CHANNEL=google_play blocks digital Razorpay even if client claims direct_apk
  const storePayments = new PaymentsService(
    runtime,
    app.get(AvailabilityService),
    undefined,
    new ConfigService({
      NODE_ENV: 'test',
      PAYMENT_PROVIDER: 'razorpay-test',
      PAYMENTS_ENABLED: 'true',
      DISTRIBUTION_CHANNEL: 'google_play',
      STORE_BILLING_ENABLED: 'false',
      RAZORPAY_KEY_ID: SANDBOX_KEY_ID,
      RAZORPAY_KEY_SECRET: SANDBOX_KEY_SECRET,
      RAZORPAY_WEBHOOK_SECRET: SANDBOX_WEBHOOK_SECRET,
    }),
  );
  const storeCap = storePayments.getCapabilities();
  assert.equal(storeCap.directApkDigitalCheckoutEnabled, false);
  assert.deepEqual(storeCap.supportedPurposes, ['BOOKING']);
  await assert.rejects(
    storePayments.create(userAId, {
      purpose: 'COURSE',
      courseId: paidCourseId,
      idempotencyKey: 'blk-server-store',
      distributionChannel: 'direct_apk',
    }),
    (err: unknown) => err instanceof ForbiddenException,
  );
});

test('course checkout calculates price on server, enforces signature/capture/amount/currency, grants timed access, prevents duplicates, issues receipt PDF, and supports repurchase after expiry', async () => {
  // Unauthenticated and unpaid checks
  await request(server).post('/api/v1/payments/orders').send({ purpose: 'COURSE', courseId: paidCourseId, idempotencyKey: 'unauth' }).expect(401);
  await request(server).get(`/api/v1/me/courses/${paidCourseId}/enrollment`).set('Authorization', auth(tokenA)).expect(403);
  await request(server).post(`/api/v1/courses/${paidCourseId}/enrollments`).set('Authorization', auth(tokenA)).send({}).expect(403);

  // Client cannot pass amountMinor/currency overrides
  await request(server)
    .post('/api/v1/payments/orders')
    .set('Authorization', auth(tokenA))
    .send({
      purpose: 'COURSE',
      courseId: paidCourseId,
      idempotencyKey: 'forge-price',
      amountMinor: 100,
    })
    .expect(400);

  const createsBefore = razorpayOrderCreateCalls;
  const createRes = await request(server)
    .post('/api/v1/payments/orders')
    .set('Authorization', auth(tokenA))
    .send({
      purpose: 'COURSE',
      courseId: paidCourseId,
      idempotencyKey: 'course-order-a1',
      distributionChannel: 'direct_apk',
    })
    .expect(201);
  assert.equal(createRes.body.purpose, 'COURSE');
  assert.equal(createRes.body.courseId, paidCourseId);
  assert.equal(createRes.body.amountMinor, 149900);
  assert.equal(createRes.body.currency, 'INR');
  assert.equal(createRes.body.status, 'PENDING');
  assert.equal(createRes.body.paymentStatus, 'PENDING');
  assert.ok(createRes.body.providerOrderId);
  assert.equal(razorpayOrderCreateCalls, createsBefore + 1);

  const orderId = createRes.body.id as string;
  const providerOrderId = createRes.body.providerOrderId as string;

  // Idempotency key returns identical order without re-creating Razorpay order
  const replay = await request(server)
    .post('/api/v1/payments/orders')
    .set('Authorization', auth(tokenA))
    .send({
      purpose: 'COURSE',
      courseId: paidCourseId,
      idempotencyKey: 'course-order-a1',
      distributionChannel: 'direct_apk',
    })
    .expect(201);
  assert.equal(replay.body.id, orderId);
  assert.equal(razorpayOrderCreateCalls, createsBefore + 1);

  // Unauthorized access by userB must return 404 on order, verify, cancel, receipt
  await request(server).get(`/api/v1/payments/orders/${orderId}`).set('Authorization', auth(tokenB)).expect(404);
  await request(server)
    .post(`/api/v1/payments/orders/${orderId}/verify`)
    .set('Authorization', auth(tokenB))
    .send({ paymentId: 'pay_other01', signature: signCheckout(providerOrderId, 'pay_other01') })
    .expect(404);
  await request(server).post(`/api/v1/payments/orders/${orderId}/cancel`).set('Authorization', auth(tokenB)).expect(404);
  await request(server).get(`/api/v1/payments/orders/${orderId}/receipt.pdf`).set('Authorization', auth(tokenB)).expect(404);

  // Bad signature rejects (403) and does not enroll
  const badSigPay = 'pay_p46CourseBadSig1';
  remotePayments.set(badSigPay, {
    id: badSigPay,
    order_id: providerOrderId,
    amount: 149900,
    currency: 'INR',
    status: 'captured',
    captured: true,
  });
  await request(server)
    .post(`/api/v1/payments/orders/${orderId}/verify`)
    .set('Authorization', auth(tokenA))
    .send({ paymentId: badSigPay, signature: 'a'.repeat(64) })
    .expect(403);
  await request(server).get(`/api/v1/me/courses/${paidCourseId}/enrollment`).set('Authorization', auth(tokenA)).expect(403);

  // Authorized (uncaptured) remote payment rejects (409 PAYMENT_NOT_CAPTURED)
  const authOnlyPay = 'pay_p46CourseAuthOnly1';
  remotePayments.set(authOnlyPay, {
    id: authOnlyPay,
    order_id: providerOrderId,
    amount: 149900,
    currency: 'INR',
    status: 'authorized',
    captured: false,
  });
  const uncaptured = await request(server)
    .post(`/api/v1/payments/orders/${orderId}/verify`)
    .set('Authorization', auth(tokenA))
    .send({ paymentId: authOnlyPay, signature: signCheckout(providerOrderId, authOnlyPay) })
    .expect(409);
  assert.equal(uncaptured.body.code, 'PAYMENT_NOT_CAPTURED');

  // Amount mismatch rejects (403 PAYMENT_AMOUNT_MISMATCH)
  const wrongAmtPay = 'pay_p46CourseWrongAmt1';
  remotePayments.set(wrongAmtPay, {
    id: wrongAmtPay,
    order_id: providerOrderId,
    amount: 99900,
    currency: 'INR',
    status: 'captured',
    captured: true,
  });
  const amtMismatch = await request(server)
    .post(`/api/v1/payments/orders/${orderId}/verify`)
    .set('Authorization', auth(tokenA))
    .send({ paymentId: wrongAmtPay, signature: signCheckout(providerOrderId, wrongAmtPay) })
    .expect(403);
  assert.equal(amtMismatch.body.code, 'PAYMENT_AMOUNT_MISMATCH');

  // Currency mismatch rejects (403 PAYMENT_AMOUNT_MISMATCH)
  const wrongCurPay = 'pay_p46CourseWrongCur1';
  remotePayments.set(wrongCurPay, {
    id: wrongCurPay,
    order_id: providerOrderId,
    amount: 149900,
    currency: 'USD',
    status: 'captured',
    captured: true,
  });
  await request(server)
    .post(`/api/v1/payments/orders/${orderId}/verify`)
    .set('Authorization', auth(tokenA))
    .send({ paymentId: wrongCurPay, signature: signCheckout(providerOrderId, wrongCurPay) })
    .expect(403);

  // Valid verified capture unlocks enrollment, sets 30-day validity, and generates receipt PDF
  const validPay = 'pay_p46CourseValid1';
  remotePayments.set(validPay, {
    id: validPay,
    order_id: providerOrderId,
    amount: 149900,
    currency: 'INR',
    status: 'captured',
    captured: true,
  });
  const verifyRes = await request(server)
    .post(`/api/v1/payments/orders/${orderId}/verify`)
    .set('Authorization', auth(tokenA))
    .send({ paymentId: validPay, signature: signCheckout(providerOrderId, validPay) })
    .expect(201);
  assert.equal(verifyRes.body.status, 'CAPTURED');

  const enrollRes = await request(server)
    .get(`/api/v1/me/courses/${paidCourseId}/enrollment`)
    .set('Authorization', auth(tokenA))
    .expect(200);
  assert.equal(enrollRes.body.enrollmentStatus, 'ACTIVE');
  assert.equal(enrollRes.body.accessSource, 'VERIFIED_PURCHASE');
  assert.equal(enrollRes.body.purchaseOrderId, orderId);
  assert.ok(enrollRes.body.expiresAt, 'validityDays=30 must set expiresAt');
  const expiresDiffDays =
    (new Date(enrollRes.body.expiresAt).getTime() - Date.now()) / 86_400_000;
  assert.ok(expiresDiffDays > 29 && expiresDiffDays <= 30.1);

  // Duplicate course purchase while active is prevented
  const dupOrder = await request(server)
    .post('/api/v1/payments/orders')
    .set('Authorization', auth(tokenA))
    .send({
      purpose: 'COURSE',
      courseId: paidCourseId,
      idempotencyKey: 'course-order-dup',
      distributionChannel: 'direct_apk',
    })
    .expect(409);
  assert.equal(dupOrder.body.code, 'PAYMENT_COURSE_ALREADY_OWNED');

  // Cannot cancel already-captured order
  await request(server)
    .post(`/api/v1/payments/orders/${orderId}/cancel`)
    .set('Authorization', auth(tokenA))
    .expect(409);

  // Order detail & PDF receipt accessible to owner only
  const detail = await request(server)
    .get(`/api/v1/payments/orders/${orderId}`)
    .set('Authorization', auth(tokenA))
    .expect(200);
  assert.equal(detail.body.paymentStatus, 'CAPTURED');
  assert.ok(detail.body.receipt?.number);

  const pdfRes = await request(server)
    .get(`/api/v1/payments/orders/${orderId}/receipt.pdf`)
    .set('Authorization', auth(tokenA))
    .expect(200);
  assert.match(String(pdfRes.headers['content-type']), /application\/pdf/);
  assert.ok(Buffer.from(pdfRes.body).toString('utf8').startsWith('%PDF-'));

  // Refund lifecycle: reject forged signature, refund.created keeps access, refund.failed keeps access, refund.processed revokes!
  const rfndId = 'rfnd_p46CourseFull01';
  const createdBody = JSON.stringify({
    event: 'refund.created',
    payload: { refund: { entity: { id: rfndId, payment_id: validPay, amount: 149900, currency: 'INR', status: 'pending' } } },
  });
  await request(server)
    .post('/api/v1/payments/webhooks/razorpay')
    .set('content-type', 'application/json')
    .set('x-razorpay-signature', '0'.repeat(64))
    .set('x-razorpay-event-id', 'evt_bad_rfnd')
    .send(createdBody)
    .expect(403);

  remoteRefunds.set(rfndId, {
    id: rfndId,
    payment_id: validPay,
    amount: 149900,
    currency: 'INR',
    status: 'pending',
  });
  const evtCreated = `evt_rfnd_created_${randomUUID()}`;
  createdWebhookEventIds.push(evtCreated);
  const createdRes = await request(server)
    .post('/api/v1/payments/webhooks/razorpay')
    .set('content-type', 'application/json')
    .set('x-razorpay-signature', signWebhook(createdBody))
    .set('x-razorpay-event-id', evtCreated)
    .send(createdBody)
    .expect(200);
  assert.equal(createdRes.body.refundStatus, 'REQUESTED');
  await request(server).get(`/api/v1/me/courses/${paidCourseId}/enrollment`).set('Authorization', auth(tokenA)).expect(200);

  // Full processed refund revokes Enrollment & transitions paymentStatus -> REFUNDED
  remoteRefunds.set(rfndId, {
    id: rfndId,
    payment_id: validPay,
    amount: 149900,
    currency: 'INR',
    status: 'processed',
  });
  const procBody = JSON.stringify({
    event: 'refund.processed',
    payload: { refund: { entity: { id: rfndId, payment_id: validPay, amount: 149900, currency: 'INR', status: 'processed' } } },
  });
  const evtProcessed = `evt_rfnd_proc_${randomUUID()}`;
  createdWebhookEventIds.push(evtProcessed);
  const procRes = await request(server)
    .post('/api/v1/payments/webhooks/razorpay')
    .set('content-type', 'application/json')
    .set('x-razorpay-signature', signWebhook(procBody))
    .set('x-razorpay-event-id', evtProcessed)
    .send(procBody)
    .expect(200);
  assert.equal(procRes.body.status, 'REFUNDED');
  assert.equal(procRes.body.refundStatus, 'PROCESSED');

  // Access revoked!
  await request(server).get(`/api/v1/me/courses/${paidCourseId}/enrollment`).set('Authorization', auth(tokenA)).expect(403);

  // Duplicate refund webhook is idempotent
  const dupRfndRes = await request(server)
    .post('/api/v1/payments/webhooks/razorpay')
    .set('content-type', 'application/json')
    .set('x-razorpay-signature', signWebhook(procBody))
    .set('x-razorpay-event-id', evtProcessed)
    .send(procBody)
    .expect(200);
  assert.equal(dupRfndRes.body.duplicate, true);

  // Reconciliation preview must NOT re-grant enrollment for a refunded order
  const reconcilePreview = await request(server)
    .post('/api/v1/admin/troubleshooting/actions/reconcile_verified_enrollments/preview')
    .set('Authorization', auth(superAdminToken))
    .send({})
    .expect(201);
  assert.equal(reconcilePreview.body.impactPreview?.affectedCount, 0);

  // Repurchase after expiry: grant enrollment with past expiresAt, confirm locked (403), then buy again!
  await owner.enrollment.update({
    where: { userId_courseId: { userId: userAId, courseId: paidCourseId } },
    data: {
      enrollmentStatus: 'ACTIVE',
      expiresAt: new Date(Date.now() - 60_000),
    },
  });
  await request(server).get(`/api/v1/me/courses/${paidCourseId}/enrollment`).set('Authorization', auth(tokenA)).expect(403);

  const renewOrder = await request(server)
    .post('/api/v1/payments/orders')
    .set('Authorization', auth(tokenA))
    .send({
      purpose: 'COURSE',
      courseId: paidCourseId,
      idempotencyKey: 'course-order-renew-a2',
      distributionChannel: 'direct_apk',
    })
    .expect(201);
  const renewPay = 'pay_p46CourseRenew1';
  remotePayments.set(renewPay, {
    id: renewPay,
    order_id: renewOrder.body.providerOrderId,
    amount: 149900,
    currency: 'INR',
    status: 'captured',
    captured: true,
  });
  await request(server)
    .post(`/api/v1/payments/orders/${renewOrder.body.id}/verify`)
    .set('Authorization', auth(tokenA))
    .send({ paymentId: renewPay, signature: signCheckout(renewOrder.body.providerOrderId, renewPay) })
    .expect(201);
  const renewed = await request(server)
    .get(`/api/v1/me/courses/${paidCourseId}/enrollment`)
    .set('Authorization', auth(tokenA))
    .expect(200);
  assert.equal(renewed.body.enrollmentStatus, 'ACTIVE');
  assert.equal(renewed.body.purchaseOrderId, renewOrder.body.id);
});

test('paid live class enforces seat capacity, reservation holds, cancellation release, expired hold protection, failed retry, duplicate webhook, and refund seat release', async () => {
  // Free live session rejects paid order
  await request(server)
    .post('/api/v1/payments/orders')
    .set('Authorization', auth(tokenA))
    .send({
      purpose: 'LIVE_SESSION',
      liveSessionId: freeLiveSessionId,
      idempotencyKey: 'free-live-order',
      distributionChannel: 'direct_apk',
    })
    .expect(400);

  // Reserve both seats (capacity = 2) with userA and userB
  const orderA = await request(server)
    .post('/api/v1/payments/orders')
    .set('Authorization', auth(tokenA))
    .send({
      purpose: 'LIVE_SESSION',
      liveSessionId: paidLiveSessionId,
      idempotencyKey: 'live-seat-a1',
      distributionChannel: 'direct_apk',
    })
    .expect(201);
  assert.equal(orderA.body.amountMinor, 49900);
  assert.equal(orderA.body.reservation?.status, 'RESERVED');

  const orderB = await request(server)
    .post('/api/v1/payments/orders')
    .set('Authorization', auth(tokenB))
    .send({
      purpose: 'LIVE_SESSION',
      liveSessionId: paidLiveSessionId,
      idempotencyKey: 'live-seat-b1',
      distributionChannel: 'direct_apk',
    })
    .expect(201);

  const fullAvail = await request(server)
    .get(`/api/v1/commerce/live/${paidLiveSessionId}/availability`)
    .set('Authorization', auth(tokenC))
    .expect(200);
  assert.equal(fullAvail.body.available, 0);

  // User C blocked when full
  const fullErr = await request(server)
    .post('/api/v1/payments/orders')
    .set('Authorization', auth(tokenC))
    .send({
      purpose: 'LIVE_SESSION',
      liveSessionId: paidLiveSessionId,
      idempotencyKey: 'live-seat-c-full',
      distributionChannel: 'direct_apk',
    })
    .expect(409);
  assert.equal(fullErr.body.code, 'PAYMENT_LIVE_CLASS_FULL');

  // User B cancels order -> seat immediately released!
  const cancelB = await request(server)
    .post(`/api/v1/payments/orders/${orderB.body.id}/cancel`)
    .set('Authorization', auth(tokenB))
    .expect(201);
  assert.equal(cancelB.body.paymentStatus, 'CANCELLED');

  const afterCancelAvail = await request(server)
    .get(`/api/v1/commerce/live/${paidLiveSessionId}/availability`)
    .set('Authorization', auth(tokenC))
    .expect(200);
  assert.equal(afterCancelAvail.body.available, 1);

  // User C reserves released seat, then reservation expires before late verify -> RECONCILIATION_REQUIRED & no seat granted!
  const orderC = await request(server)
    .post('/api/v1/payments/orders')
    .set('Authorization', auth(tokenC))
    .send({
      purpose: 'LIVE_SESSION',
      liveSessionId: paidLiveSessionId,
      idempotencyKey: 'live-seat-c1',
      distributionChannel: 'direct_apk',
    })
    .expect(201);

  const pastExpiry = new Date(Date.now() - 60_000);
  await owner.seatReservation.updateMany({
    where: { orderId: orderC.body.id },
    data: { expiresAt: pastExpiry },
  });
  await owner.paymentOrder.update({
    where: { id: orderC.body.id },
    data: { expiresAt: pastExpiry },
  });

  const expiredOrderFetch = await request(server)
    .get(`/api/v1/payments/orders/${orderC.body.id}`)
    .set('Authorization', auth(tokenC))
    .expect(200);
  assert.equal(expiredOrderFetch.body.paymentStatus, 'EXPIRED');

  const latePayC = 'pay_p46LiveLateExpired1';
  remotePayments.set(latePayC, {
    id: latePayC,
    order_id: orderC.body.providerOrderId,
    amount: 49900,
    currency: 'INR',
    status: 'captured',
    captured: true,
  });
  const lateVerify = await request(server)
    .post(`/api/v1/payments/orders/${orderC.body.id}/verify`)
    .set('Authorization', auth(tokenC))
    .send({ paymentId: latePayC, signature: signCheckout(orderC.body.providerOrderId, latePayC) })
    .expect(201);
  assert.equal(lateVerify.body.status, 'RECONCILIATION_REQUIRED');
  const regC = await owner.liveSessionRegistration.findUnique({
    where: { userId_sessionId: { userId: userCId, sessionId: paidLiveSessionId } },
  });
  assert.equal(regC, null);

  // User A first payment fails via webhook (payment.failed) + duplicate webhook ignored, then retry captures cleanly
  const failedPayA = 'pay_p46LiveFailA1';
  remotePayments.set(failedPayA, {
    id: failedPayA,
    order_id: orderA.body.providerOrderId,
    amount: 49900,
    currency: 'INR',
    status: 'failed',
    captured: false,
  });
  const failBody = JSON.stringify({
    event: 'payment.failed',
    payload: { payment: { entity: { id: failedPayA, order_id: orderA.body.providerOrderId } } },
  });
  const evtFailA = `evt_fail_${randomUUID()}`;
  createdWebhookEventIds.push(evtFailA);
  const failHookRes = await request(server)
    .post('/api/v1/payments/webhooks/razorpay')
    .set('content-type', 'application/json')
    .set('x-razorpay-signature', signWebhook(failBody))
    .set('x-razorpay-event-id', evtFailA)
    .send(failBody)
    .expect(200);
  assert.equal(failHookRes.body.status, 'PENDING');

  const dupFailRes = await request(server)
    .post('/api/v1/payments/webhooks/razorpay')
    .set('content-type', 'application/json')
    .set('x-razorpay-signature', signWebhook(failBody))
    .set('x-razorpay-event-id', evtFailA)
    .send(failBody)
    .expect(200);
  assert.equal(dupFailRes.body.duplicate, true);

  // User A second attempt captures!
  const okPayA = 'pay_p46LiveOkA2';
  remotePayments.set(okPayA, {
    id: okPayA,
    order_id: orderA.body.providerOrderId,
    amount: 49900,
    currency: 'INR',
    status: 'captured',
    captured: true,
  });
  const okResA = await request(server)
    .post(`/api/v1/payments/orders/${orderA.body.id}/verify`)
    .set('Authorization', auth(tokenA))
    .send({ paymentId: okPayA, signature: signCheckout(orderA.body.providerOrderId, okPayA) })
    .expect(201);
  assert.equal(okResA.body.status, 'CAPTURED');

  const regA = await owner.liveSessionRegistration.findUnique({
    where: { userId_sessionId: { userId: userAId, sessionId: paidLiveSessionId } },
  });
  assert.equal(regA?.status, 'REGISTERED');

  // Duplicate paid registration for userA is rejected
  const dupRegErr = await request(server)
    .post('/api/v1/payments/orders')
    .set('Authorization', auth(tokenA))
    .send({
      purpose: 'LIVE_SESSION',
      liveSessionId: paidLiveSessionId,
      idempotencyKey: 'live-seat-a-dup',
      distributionChannel: 'direct_apk',
    })
    .expect(409);
  assert.equal(dupRegErr.body.code, 'PAYMENT_LIVE_CLASS_ALREADY_BOOKED');

  // Refund failed keeps registration intact; refund processed cancels registration & releases seat!
  const rfndFailedId = 'rfnd_p46LiveFail1';
  remoteRefunds.set(rfndFailedId, {
    id: rfndFailedId,
    payment_id: okPayA,
    amount: 49900,
    currency: 'INR',
    status: 'failed',
  });
  const rfndFailBody = JSON.stringify({
    event: 'refund.failed',
    payload: { refund: { entity: { id: rfndFailedId, payment_id: okPayA, amount: 49900, currency: 'INR', status: 'failed' } } },
  });
  const evtRfndFail = `evt_rfnd_fail_${randomUUID()}`;
  createdWebhookEventIds.push(evtRfndFail);
  const rfndFailRes = await request(server)
    .post('/api/v1/payments/webhooks/razorpay')
    .set('content-type', 'application/json')
    .set('x-razorpay-signature', signWebhook(rfndFailBody))
    .set('x-razorpay-event-id', evtRfndFail)
    .send(rfndFailBody)
    .expect(200);
  assert.equal(rfndFailRes.body.status, 'CAPTURED');
  assert.equal(rfndFailRes.body.refundStatus, 'FAILED');

  const rfndLiveId = 'rfnd_p46LiveOk1';
  remoteRefunds.set(rfndLiveId, {
    id: rfndLiveId,
    payment_id: okPayA,
    amount: 49900,
    currency: 'INR',
    status: 'processed',
  });
  const rfndLiveBody = JSON.stringify({
    event: 'refund.processed',
    payload: { refund: { entity: { id: rfndLiveId, payment_id: okPayA, amount: 49900, currency: 'INR', status: 'processed' } } },
  });
  const evtRfndLive = `evt_rfnd_live_${randomUUID()}`;
  createdWebhookEventIds.push(evtRfndLive);
  const rfndLiveRes = await request(server)
    .post('/api/v1/payments/webhooks/razorpay')
    .set('content-type', 'application/json')
    .set('x-razorpay-signature', signWebhook(rfndLiveBody))
    .set('x-razorpay-event-id', evtRfndLive)
    .send(rfndLiveBody)
    .expect(200);
  assert.equal(rfndLiveRes.body.status, 'REFUNDED');

  const cancelledRegA = await owner.liveSessionRegistration.findUnique({
    where: { userId_sessionId: { userId: userAId, sessionId: paidLiveSessionId } },
  });
  assert.equal(cancelledRegA?.status, 'CANCELLED');
  const freedAvail = await request(server)
    .get(`/api/v1/commerce/live/${paidLiveSessionId}/availability`)
    .set('Authorization', auth(tokenB))
    .expect(200);
  assert.equal(freedAvail.body.available, 2);
});

test('consultation booking Razorpay flow and unified admin payment & commerce monitoring preserve existing behavior', async () => {
  const slot = new Date('2027-07-15T05:30:00.000Z'); // 11:00 IST
  const booking = await owner.booking.create({
    data: {
      userId: userAId,
      consultationServiceId: serviceId,
      startAt: slot,
      endAt: new Date(slot.getTime() + 3600_000),
      status: 'PENDING_PAYMENT',
      paymentStatus: 'PENDING',
      priceMinorSnapshot: 75000,
      currency: 'INR',
      expiresAt: new Date(Date.now() + 600_000),
    },
  });
  createdBookingIds.push(booking.id);

  const bkOrder = await request(server)
    .post('/api/v1/payments/orders')
    .set('Authorization', auth(tokenA))
    .send({
      bookingId: booking.id,
      idempotencyKey: 'bk-order-p46-1',
    })
    .expect(201);
  assert.equal(bkOrder.body.purpose, 'BOOKING');
  assert.equal(bkOrder.body.amountMinor, 75000);

  const bkPay = 'pay_p46BookingOk1';
  remotePayments.set(bkPay, {
    id: bkPay,
    order_id: bkOrder.body.providerOrderId,
    amount: 75000,
    currency: 'INR',
    status: 'captured',
    captured: true,
  });
  const bkVerify = await request(server)
    .post(`/api/v1/payments/orders/${bkOrder.body.id}/verify`)
    .set('Authorization', auth(tokenA))
    .send({ paymentId: bkPay, signature: signCheckout(bkOrder.body.providerOrderId, bkPay) })
    .expect(201);
  assert.equal(bkVerify.body.status, 'CAPTURED');

  // Admin unified monitoring shows COURSE, LIVE_SESSION, and BOOKING with derived paymentStatus
  const adminPayments = await request(server)
    .get('/api/v1/admin/payments?page=1&pageSize=50')
    .set('Authorization', auth(superAdminToken))
    .expect(200);
  const purposes = new Set((adminPayments.body.items as Array<{ purpose: string }>).map((i) => i.purpose));
  assert.ok(purposes.has('COURSE'));
  assert.ok(purposes.has('LIVE_SESSION'));
  assert.ok(purposes.has('BOOKING'));
  assert.ok(
    (adminPayments.body.items as Array<{ paymentStatus?: string }>).some(
      (i) => i.paymentStatus === 'REFUNDED',
    ),
  );
  assert.equal(adminPayments.body.gateway?.distributionChannel, 'direct_apk');
  assert.equal(adminPayments.body.gateway?.directApkDigitalCheckoutEnabled, true);
  assert.ok((adminPayments.body.summary?.refundedCount ?? 0) >= 2);
});
