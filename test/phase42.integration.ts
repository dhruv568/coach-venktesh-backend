import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { createHmac, randomUUID } from 'node:crypto';
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import dotenv from 'dotenv';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import type { Server } from 'node:http';
import request from 'supertest';
import { PrismaService } from '../src/database/prisma.service.js';
import { SessionService } from '../src/auth/services/session.service.js';
import { OTP_HTTP_TRANSPORT } from '../src/auth/services/otp.service.js';
import { configureHttp } from '../src/common/http.js';
import { REPAIR_ACTION_CATALOG, TroubleshootingService } from '../src/admin/troubleshooting.service.js';
import { IntegrationsHealthService } from '../src/admin/integrations-health.service.js';
import { AdminOperationsService } from '../src/admin/admin-operations.service.js';
import { CatalogueService } from '../src/courses/catalogue.service.js';
import { RAZORPAY_CLIENT_FACTORY, type RazorpayClientFactory } from '../src/payments/provider.js';

let app: INestApplication;
let db: PrismaService;
let owner: PrismaService;
let server: Server;
let adminToken: string;
let adminUserId: string;

type OtpBehavior =
  | 'ok'
  | 'verify_false'
  | 'verify_false_expired'
  | 'verify_400'
  | 'verify_401'
  | 'verify_500'
  | 'timeout'
  | 'rate_limit';

let otpBehavior: OtpBehavior = 'ok';
let sendCalls = 0;
let verifyCalls = 0;
const mockPayments = new Map<string, { id: string; order_id: string; amount: number; currency: string; status: string; captured: boolean }>();

const envBackup: Record<string, string | undefined> = {};
const WEBHOOK_SECRET = 'phase42_test_webhook_secret';
const OTP_SEND_URL = 'https://sms-otp.myprofunnels.co.in/dev/otp/send';
const OTP_VERIFY_URL = 'https://sms-otp.myprofunnels.co.in/dev/otp/verify';

function setEnv(values: Record<string, string>) {
  for (const [key, val] of Object.entries(values)) {
    if (!(key in envBackup)) envBackup[key] = process.env[key];
    process.env[key] = val;
  }
}

before(async () => {
  assert.ok(process.env.LOCAL_REGRESSION_DATABASE, 'Run only via isolated local regression runner');
  const env = dotenv.parse(readFileSync('.env'));
  const migration = dotenv.parse(readFileSync('.env.migration'));
  setEnv({
    ...env,
    NODE_ENV: 'test',
    PORT: '3000',
    JWT_ACCESS_SECRET: 'phase42_jwt_secret_not_used_directly',
    SMS_PROVIDER: ' myprofunnels ',
    MYPROFUNNELS_SMS_API_KEY: ' phase42-test-key ',
    MYPROFUNNELS_OTP_API_URL: `${OTP_SEND_URL}/`,
    MYPROFUNNELS_OTP_VERIFY_URL: `${OTP_VERIFY_URL}/`,
    MYPROFUNNELS_OTP_ID: ' phase42-template ',
    MYPROFUNNELS_OTP_EXPIRY: '5',
    MYPROFUNNELS_OTP_LENGTH: '6',
    FIREBASE_ENABLED: 'false',
    FIREBASE_PRIVATE_KEY: 'invalid-unconfigured-key',
    PAYMENT_PROVIDER: 'razorpay-test',
    PAYMENTS_ENABLED: 'true',
    RAZORPAY_KEY_ID: 'rzp_test_phase4200000001',
    RAZORPAY_KEY_SECRET: 'rzp_test_secret_phase42_only',
    RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET,
  });

  db = new PrismaService(new ConfigService({ DATABASE_URL: env.DATABASE_URL }));
  owner = new PrismaService(new ConfigService({ DATABASE_URL: migration.MIGRATION_DATABASE_URL }));

  const otpTransport: typeof fetch = async (input) => {
    const url = String(input);
    if (url === OTP_SEND_URL) {
      sendCalls += 1;
      if (otpBehavior === 'rate_limit') {
        return Response.json({ return: false, status_code: 429, message: 'Rate limit exceeded' }, { status: 429 });
      }
      return Response.json({ return: true, status_code: 200, request_id: `req_${sendCalls}` });
    }
    if (url === OTP_VERIFY_URL) {
      verifyCalls += 1;
      switch (otpBehavior) {
        case 'ok':
          return Response.json({ return: true, status_code: 200, message: 'OTP verified' });
        case 'verify_false':
          return Response.json({ return: false, status_code: 200, message: 'Invalid OTP' });
        case 'verify_false_expired':
          return Response.json({ return: false, status_code: 200, message: 'OTP expired' });
        case 'verify_400':
          return Response.json({ return: false, status_code: 400, message: 'Invalid OTP' }, { status: 400 });
        case 'verify_401':
          return Response.json({ message: 'Unauthorized API key' }, { status: 401 });
        case 'verify_500':
          return Response.json({ message: 'Gateway down' }, { status: 500 });
        case 'rate_limit':
          return Response.json({ return: false, status_code: 429, message: 'Too many requests' }, { status: 429 });
        case 'timeout':
          throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      }
    }
    throw new Error(`Unexpected OTP URL: ${url}`);
  };

  const razorpayFactory: RazorpayClientFactory = () => ({
    orders: { create: async () => ({ id: `order_${randomUUID().replace(/-/g, '').slice(0, 12)}` }) },
    payments: {
      fetch: async (paymentId) => {
        const rec = mockPayments.get(paymentId);
        if (!rec) throw new Error('Unknown test payment');
        return rec;
      },
    },
  });

  const { AppModule } = await import('../src/app.module.js');
  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(PrismaService)
    .useValue(db)
    .overrideProvider(OTP_HTTP_TRANSPORT)
    .useValue(otpTransport)
    .overrideProvider(RAZORPAY_CLIENT_FACTORY)
    .useValue(razorpayFactory)
    .compile();

  app = module.createNestApplication({ logger: false, rawBody: true });
  configureHttp(app, () => {});
  await app.listen(0, '127.0.0.1');
  server = app.getHttpServer() as Server;

  const adminUser = await owner.user.create({
    data: {
      phone: '+919876540042',
      role: 'SUPER_ADMIN',
      status: 'ACTIVE',
      profile: { create: { name: 'Phase 42 Admin', notificationsEnabled: true } },
    },
  });
  adminUserId = adminUser.id;
  adminToken = (await app.get(SessionService).createSession(adminUser.id)).token;
});

after(async () => {
  await app?.close();
  await db?.$disconnect();
  await owner?.$disconnect();
  for (const [key, val] of Object.entries(envBackup)) {
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
});

test('OTP verify & step-up verify map MyProFunnels responses accurately without burning attempts on 503', async () => {
  otpBehavior = 'ok';
  const studentPhone = '+919876543210';

  const reqRes = await request(server)
    .post('/api/v1/auth/request-otp')
    .send({ phone: studentPhone, name: 'Seeker' })
    .expect(200);
  const challengeId = reqRes.body.challengeId as string;
  assert.ok(challengeId);

  // 1. Provider HTTP 500 -> 503 with user-friendly message AND attempts must NOT increment
  otpBehavior = 'verify_500';
  const err503 = await request(server)
    .post('/api/v1/auth/verify-otp')
    .send({ challengeId, code: '123456' })
    .expect(503);
  assert.match(err503.body.message, /temporarily unavailable/i);
  const after503 = await db.otpChallenge.findUnique({ where: { id: challengeId } });
  assert.equal(after503?.attempts, 0);

  // 2. Provider timeout -> 503 AND attempts must NOT increment
  otpBehavior = 'timeout';
  const errTimeout = await request(server)
    .post('/api/v1/auth/verify-otp')
    .send({ challengeId, code: '123456' })
    .expect(503);
  assert.match(errTimeout.body.message, /timed out/i);
  const afterTimeout = await db.otpChallenge.findUnique({ where: { id: challengeId } });
  assert.equal(afterTimeout?.attempts, 0);

  // 3. Provider HTTP 200 { return: false, message: 'Invalid OTP' } -> 401 (NOT 503!) and increments attempts
  otpBehavior = 'verify_false';
  const errInvalid = await request(server)
    .post('/api/v1/auth/verify-otp')
    .send({ challengeId, code: '000000' })
    .expect(401);
  assert.match(errInvalid.body.message, /invalid verification code/i);
  const afterInvalid = await db.otpChallenge.findUnique({ where: { id: challengeId } });
  assert.equal(afterInvalid?.attempts, 1);

  // 4. Provider HTTP 200 { return: false, message: 'OTP expired' } -> 401 expired message (NOT 503!)
  otpBehavior = 'verify_false_expired';
  const errExpired = await request(server)
    .post('/api/v1/auth/verify-otp')
    .send({ challengeId, code: '000000' })
    .expect(401);
  assert.match(errExpired.body.message, /expired/i);

  // 5. Gateway credential error HTTP 401 -> 503 (NOT user OTP 401!) and does NOT increment attempts
  otpBehavior = 'verify_401';
  await request(server)
    .post('/api/v1/auth/verify-otp')
    .send({ challengeId, code: '000000' })
    .expect(503);
  const afterGateway401 = await db.otpChallenge.findUnique({ where: { id: challengeId } });
  assert.equal(afterGateway401?.attempts, 2);

  // 5b. Provider HTTP 400 invalid OTP -> 401 and increments attempts
  otpBehavior = 'verify_400';
  await request(server)
    .post('/api/v1/auth/verify-otp')
    .send({ challengeId, code: '000000' })
    .expect(401);

  // 6. Valid code succeeds and creates single-device session
  otpBehavior = 'ok';
  const ok1 = await request(server)
    .post('/api/v1/auth/verify-otp')
    .send({ challengeId, code: '123456' })
    .expect(200);
  assert.ok(ok1.body.token);

  // Re-login revokes prior session (single-device enforcement preserved)
  await owner.otpChallenge.updateMany({
    where: { phone: studentPhone },
    data: { createdAt: new Date(Date.now() - 120_000), resendAt: new Date(Date.now() - 60_000) },
  });
  const reqRes2 = await request(server)
    .post('/api/v1/auth/request-otp')
    .send({ phone: studentPhone })
    .expect(200);
  const ok2 = await request(server)
    .post('/api/v1/auth/verify-otp')
    .send({ challengeId: reqRes2.body.challengeId, code: '123456' })
    .expect(200);
  assert.notEqual(ok2.body.token, ok1.body.token);
  await request(server).get('/api/v1/auth/me').set('Authorization', `Bearer ${ok1.body.token}`).expect(401);
  await request(server).get('/api/v1/auth/me').set('Authorization', `Bearer ${ok2.body.token}`).expect(200);

  // 7. Step-up OTP request & verify rejects { return: false } with 401 and succeeds with 200
  const stepReq = await request(server)
    .post('/api/v1/auth/step-up/request-otp')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({})
    .expect(200);
  otpBehavior = 'verify_false';
  const stepInvalid = await request(server)
    .post('/api/v1/auth/step-up/verify-otp')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ challengeId: stepReq.body.challengeId, code: '111111' })
    .expect(401);
  assert.match(stepInvalid.body.message, /invalid verification code/i);

  otpBehavior = 'ok';
  const stepOk = await request(server)
    .post('/api/v1/auth/step-up/verify-otp')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ challengeId: stepReq.body.challengeId, code: '123456' })
    .expect(200);
  assert.equal(stepOk.body.reverified, true);
  assert.ok(stepOk.body.lastReverifiedAt);
  assert.ok(verifyCalls >= 6);
});

test('Razorpay webhook verifies signature, supports missing event-id header fallback, rejects invalid signatures, and is idempotent', async () => {
  const svc = await owner.consultationService.create({
    data: {
      slug: `phase42-consult-${randomUUID().slice(0, 8)}`,
      title: 'Phase 42 Healing Consultation',
      description: 'Webhook test consultation',
      durationMinutes: 60,
      priceMinor: 7500,
      currency: 'INR',
      isActive: true,
    },
  });
  for (let day = 0; day <= 6; day++) {
    await owner.availabilityRule.create({
      data: {
        serviceId: svc.id,
        dayOfWeek: day,
        startTime: '09:00',
        endTime: '18:00',
        slotDurationMinutes: 60,
        isActive: true,
        timezone: 'Asia/Kolkata',
      },
    });
  }
  const booking = await owner.booking.create({
    data: {
      userId: adminUserId,
      consultationServiceId: svc.id,
      startAt: new Date('2027-03-15T04:30:00.000Z'),
      endAt: new Date('2027-03-15T05:30:00.000Z'),
      status: 'PENDING_PAYMENT',
      paymentStatus: 'PENDING',
      priceMinorSnapshot: 7500,
      currency: 'INR',
      expiresAt: new Date(Date.now() + 900_000),
      idempotencyKey: randomUUID(),
    },
  });
  const gatewayOrderId = `order_Phase42${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  const order = await owner.paymentOrder.create({
    data: {
      userId: adminUserId,
      purpose: 'BOOKING',
      bookingId: booking.id,
      amountMinor: 7500,
      currency: 'INR',
      provider: 'razorpay-test',
      providerOrderId: gatewayOrderId,
      idempotencyKey: randomUUID(),
      status: 'PENDING',
    },
  });
  const paymentId = `pay_Phase42${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  mockPayments.set(paymentId, {
    id: paymentId,
    order_id: gatewayOrderId,
    amount: 7500,
    currency: 'INR',
    status: 'captured',
    captured: true,
  });

  const payloadObj = {
    event: 'payment.captured',
    payload: {
      payment: {
        entity: {
          id: paymentId,
          order_id: gatewayOrderId,
          amount: 7500,
          currency: 'INR',
          status: 'captured',
        },
      },
    },
  };
  const rawBody = JSON.stringify(payloadObj);
  const validSig = createHmac('sha256', WEBHOOK_SECRET).update(rawBody).digest('hex');

  // 1. Invalid signature must be rejected (403) without confirming payment
  await request(server)
    .post('/api/v1/payments/webhooks/razorpay')
    .set('Content-Type', 'application/json')
    .set('x-razorpay-signature', 'invalid_signature')
    .set('x-razorpay-event-id', `evt_${randomUUID()}`)
    .send(rawBody)
    .expect(403);

  // 2. Valid signature WITHOUT x-razorpay-event-id succeeds (uses sha256 payload hash fallback)
  const firstRes = await request(server)
    .post('/api/v1/payments/webhooks/razorpay')
    .set('Content-Type', 'application/json')
    .set('x-razorpay-signature', validSig)
    .send(rawBody)
    .expect(200);
  assert.equal(firstRes.body.status, 'CAPTURED');

  const updatedOrder = await db.paymentOrder.findUnique({ where: { id: order.id } });
  const updatedBooking = await db.booking.findUnique({ where: { id: booking.id } });
  assert.equal(updatedOrder?.status, 'CAPTURED');
  assert.equal(updatedBooking?.status, 'CONFIRMED');
  assert.equal(updatedBooking?.paymentStatus, 'PAID');

  // 3. Replaying exact same webhook (without event-id header) is idempotent
  const replayRes = await request(server)
    .post('/api/v1/payments/webhooks/razorpay')
    .set('Content-Type', 'application/json')
    .set('x-razorpay-signature', validSig)
    .send(rawBody)
    .expect(200);
  assert.equal(replayRes.body.status, 'CAPTURED');
  assert.equal(await db.paymentTransaction.count({ where: { orderId: order.id } }), 1);
});

test('Notifications overview and Categories handle populated, unconfigured Firebase, and empty datasets with HTTP 200', async () => {
  // 1. Live HTTP notifications overview works with FIREBASE_ENABLED=false
  const notifRes = await request(server)
    .get('/api/v1/admin/notifications/overview')
    .set('Authorization', `Bearer ${adminToken}`)
    .expect(200);
  assert.equal(typeof notifRes.body.campaignStats?.completed, 'number');
  assert.ok(Array.isArray(notifRes.body.recentCampaigns));
  assert.ok(Array.isArray(notifRes.body.hookEvents));
  assert.ok(Array.isArray(notifRes.body.scheduledReminders));

  // 2. Strict empty-dataset notifications overview (including empty scheduledReminders & null payloads/user)
  const emptyOps = new AdminOperationsService(
    {
      notificationHookEvent: { findMany: async () => [{ id: 'h1', hookType: 'LIVE_SESSION_REMINDER', entityType: 'LIVE_SESSION', entityId: 'e1', targetAudience: 'ALL', title: 'Hook', payload: null, scheduledFor: new Date(), status: 'PREPARED_NO_PROVIDER', campaignId: null, createdAt: new Date() }] },
      reminderPreference: { findMany: async () => [{ id: 'r1', entityType: 'LIVE_SESSION', entityId: 'e1', minutesBefore: 15, channel: 'PUSH', isEnabled: true, scheduledFor: new Date(), status: 'PENDING', user: null }] },
      user: { count: async () => 0 },
      userProfile: { count: async () => 0 },
      course: { count: async () => 0 },
      liveSession: { count: async () => 0 },
      notificationDevice: { count: async () => 0 },
      notificationCampaign: { groupBy: async () => [], findMany: async () => [] },
    } as never,
    { record: async () => {} } as never,
    new ConfigService({}),
    {} as never,
    {} as never,
    {
      getHealthDiagnostics: () => ({ status: 'Unavailable', summary: 'Notifications unavailable', missingFields: [] }),
      isConfiguredAndEnabled: () => false,
    } as never,
    {} as never,
    { getIntegrationsHealth: () => [] } as never,
  );
  const emptyOverview = await emptyOps.getNotificationsOverview();
  assert.equal(emptyOverview.campaignStats.completed, 0);
  assert.equal(emptyOverview.scheduledReminders[0]?.recipient.name, 'Guest');
  assert.equal(emptyOverview.firebase.diagnostics.summary, 'Notifications unavailable');

  // 3. Categories API hides inactive categories and returns empty array when no rows exist
  const inactiveCat = await owner.category.create({
    data: { name: 'Hidden Inactive Category', slug: randomUUID(), description: 'Hidden', isActive: false },
  });
  const catRes = await request(server).get('/api/v1/categories?pageSize=50').expect(200);
  assert.ok(Array.isArray(catRes.body.items));
  assert.equal(catRes.body.items.some((c: { id: string }) => c.id === inactiveCat.id), false);

  const emptyCatalogue = new CatalogueService({
    $transaction: async (ops: Array<Promise<unknown>>) => Promise.all(ops),
    category: { findMany: async () => [], count: async () => 0 },
  } as never);
  const emptyCats = await emptyCatalogue.categories({ page: 1, pageSize: 20 });
  assert.deepEqual(emptyCats, { items: [], total: 0, page: 1, pageSize: 20 });
});

test('System Health diagnostics distinguishes active vs historical incidents, preserves audit logs, and has zero visible Mux branding', async () => {
  const recentErr = await owner.systemOperationEvent.create({
    data: {
      category: 'API_ERROR',
      operationName: 'POST /api/v1/auth/verify-otp',
      status: 'FAILED',
      sanitizedMessage: 'Provider timeout',
      requestId: 'req-phase42-active',
      createdAt: new Date(),
    },
  });
  const oldResolved = await owner.systemOperationEvent.create({
    data: {
      category: 'API_ERROR',
      operationName: 'GET /api/v1/categories',
      status: 'RESOLVED',
      sanitizedMessage: 'Resolved historical cold start error',
      requestId: 'req-phase42-historical',
      resolvedAt: new Date(Date.now() - 48 * 3_600_000),
      createdAt: new Date(Date.now() - 49 * 3_600_000),
    },
  });
  const oldUnresolved = await owner.systemOperationEvent.create({
    data: {
      category: 'API_ERROR',
      operationName: 'POST /api/v1/payments/webhooks/razorpay',
      status: 'FAILED',
      sanitizedMessage: 'Older unresolved incident',
      requestId: 'req-phase42-old-open',
      createdAt: new Date(Date.now() - 48 * 3_600_000),
    },
  });

  const diagRes = await request(server)
    .get('/api/v1/admin/troubleshooting/diagnostics')
    .set('Authorization', `Bearer ${adminToken}`)
    .expect(200);

  // Verify Unverified / Healthy / Degraded / Unavailable integration names & zero visible Mux branding
  const integrations = diagRes.body.integrations as Array<{ key: string; name: string; status: string; summary: string }>;
  assert.ok(integrations.length >= 5);
  for (const item of integrations) {
    assert.ok(
      ['Healthy', 'Degraded', 'Unavailable', 'Unverified', 'Not Configured'].includes(item.status),
      `Unexpected status ${item.status}`,
    );
    assert.doesNotMatch(item.name, /mux/i);
    assert.doesNotMatch(item.summary, /\bmux\b/i);
  }
  assert.doesNotMatch(JSON.stringify(diagRes.body), /rzp_test_secret_phase42_only|phase42-test-key|webhookSecret/i);

  // Verify repair catalog also hides visible Mux wording
  for (const action of REPAIR_ACTION_CATALOG) {
    assert.doesNotMatch(action.title, /mux/i);
    assert.doesNotMatch(action.explanation, /mux/i);
  }

  // Verify unresolved incidents (both active recent AND older unresolved) are never hidden
  const openIds = new Set((diagRes.body.activeIncidents as Array<{ id: string }>).map((e) => e.id));
  assert.ok(openIds.has(recentErr.id));
  assert.ok(openIds.has(oldUnresolved.id));
  assert.equal(openIds.has(oldResolved.id), false);

  const oldUnresolvedEntry = (diagRes.body.activeIncidents as Array<{ id: string; lifecycle: string; requestId: string }>).find(
    (e) => e.id === oldUnresolved.id,
  );
  assert.equal(oldUnresolvedEntry?.lifecycle, 'HISTORICAL_UNRESOLVED');
  assert.equal(oldUnresolvedEntry?.requestId, 'req-phase42-old-open');

  // Verify historical resolved record stays in historicalErrors
  const historicalIds = new Set((diagRes.body.historicalErrors as Array<{ id: string }>).map((e) => e.id));
  assert.ok(historicalIds.has(oldResolved.id));

  // Verify audited resolution requires explicit incidentIds + reason + Super Admin + RecentAuth + Confirm,
  // updates only selected rows atomically with AuditLog, and preserves unselected active incidents.
  const ts = app.get(TroubleshootingService);
  await assert.rejects(
    ts.executeRepairAction({ id: adminUserId, role: 'ADMIN' } as never, 'resolve_acknowledged_incidents', { incidentIds: [recentErr.id], reason: 'Attempt by non super admin' }, 'req-deny'),
    (err: { status?: number }) => err.status === 403,
  );
  await assert.rejects(
    ts.executeRepairAction({ id: adminUserId, role: 'SUPER_ADMIN' } as never, 'resolve_acknowledged_incidents', {}, 'req-empty'),
    (err: { status?: number }) => err.status === 400,
  );

  // HTTP execute without recent auth / confirm must be rejected (403), and after step-up auth succeeds atomically
  await request(server)
    .post('/api/v1/admin/troubleshooting/actions/resolve_acknowledged_incidents/execute')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ incidentIds: [recentErr.id], reason: 'Missing confirm and recent auth' })
    .expect(403);

  otpBehavior = 'ok';
  await owner.otpChallenge.updateMany({
    where: { phone: '+919876540042' },
    data: { createdAt: new Date(Date.now() - 120_000), resendAt: new Date(Date.now() - 60_000) },
  });
  const stepReq = await request(server)
    .post('/api/v1/auth/step-up/request-otp')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({})
    .expect(200);
  await request(server)
    .post('/api/v1/auth/step-up/verify-otp')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ challengeId: stepReq.body.challengeId, code: '123456' })
    .expect(200);

  // Missing incidentIds over HTTP must return 400 (never resolves all!)
  await request(server)
    .post('/api/v1/admin/troubleshooting/actions/resolve_acknowledged_incidents/execute')
    .set('Authorization', `Bearer ${adminToken}`)
    .set('X-Admin-Confirm', 'true')
    .send({ reason: 'Missing IDs' })
    .expect(400);

  // Resolve ONLY recentErr.id via HTTP with VERIFIED_TECHNICAL_RECOVERY; oldUnresolved.id MUST remain FAILED
  const resolveRes = await request(server)
    .post('/api/v1/admin/troubleshooting/actions/resolve_acknowledged_incidents/execute')
    .set('Authorization', `Bearer ${adminToken}`)
    .set('X-Admin-Confirm', 'true')
    .send({
      incidentIds: [recentErr.id],
      reason: 'Verified gateway recovery after provider fix',
      resolutionType: 'VERIFIED_TECHNICAL_RECOVERY',
    })
    .expect(201);
  assert.equal(resolveRes.body.executionResult.resolvedCount, 1);
  assert.equal(resolveRes.body.executionResult.resolutionType, 'VERIFIED_TECHNICAL_RECOVERY');

  const preservedRow = await db.systemOperationEvent.findUnique({ where: { id: recentErr.id } });
  const untouchedActive = await db.systemOperationEvent.findUnique({ where: { id: oldUnresolved.id } });
  assert.equal(preservedRow?.status, 'RESOLVED');
  assert.ok(preservedRow?.resolvedAt);
  assert.equal(untouchedActive?.status, 'FAILED');
  assert.equal((preservedRow?.metadata as Record<string, unknown>)?.['resolutionType'], 'VERIFIED_TECHNICAL_RECOVERY');

  const auditRow = await db.adminAuditLog.findFirst({
    where: { actionType: 'TROUBLESHOOT_RESOLVE_ACKNOWLEDGED_INCIDENTS', targetId: recentErr.id },
  });
  assert.ok(auditRow);

  // Verify database count() accuracy exceeds the 40-item display cap
  await owner.systemOperationEvent.createMany({
    data: Array.from({ length: 42 }, (_, idx) => ({
      category: 'API_ERROR',
      operationName: `GET /api/v1/synthetic-${idx}`,
      status: 'FAILED',
      sanitizedMessage: 'Count accuracy check',
    })),
  });
  const countDiagRes = await request(server)
    .get('/api/v1/admin/troubleshooting/diagnostics')
    .set('Authorization', `Bearer ${adminToken}`)
    .expect(200);
  assert.equal(countDiagRes.body.activeIncidents.length, 40);
  assert.ok(countDiagRes.body.errorSummary.totalOpenIncidents >= 43);
  assert.equal(countDiagRes.body.errorSummary.confirmedOngoingCount, countDiagRes.body.errorSummary.totalOpenIncidents);
  assert.equal(countDiagRes.body.errorSummary.displayLimits.activeTruncated, true);
  assert.ok(countDiagRes.body.errorSummary.verifiedRecoveryCount >= 1);

  // Verify IntegrationsHealthService exposes Unverified when live delivery unverified
  const healthSvc = app.get(IntegrationsHealthService);
  assert.ok(healthSvc.getIntegrationsHealth().some((i) => i.verificationState === 'Unverified' || i.status === 'Unverified'));
});
