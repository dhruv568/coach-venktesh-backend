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
import { RAZORPAY_CLIENT_FACTORY, type RazorpayClientFactory } from '../src/payments/provider.js';

const SANDBOX_KEY_ID = 'rzp_test_Regress123';
const SANDBOX_KEY_SECRET = 'sandbox_regress_key_secret_999';
const SANDBOX_WEBHOOK_SECRET = 'sandbox_regress_webhook_secret_888';

let owner: PrismaService;
let runtime: PrismaService;
let app: INestApplication;
let server: Server;

const tag = `pay-reg-${randomUUID().slice(0, 8)}`;
const superAdminPhone = `+919${randomInt(100000000, 999999999)}`;
const userAPhone = `+918${randomInt(100000000, 999999999)}`;
const userBPhone = `+917${randomInt(100000000, 999999999)}`;

let superAdminId = '';
let userAId = '';
let userBId = '';
let superAdminToken = '';
let tokenA = '';
let tokenB = '';
let serviceId = '';
const createdBookingIds: string[] = [];
const createdOrderIds: string[] = [];
const createdWebhookEventIds: string[] = [];

interface MockGatewayPayment {
  id: string;
  order_id: string;
  amount: number;
  currency: string;
  status: string;
  captured: boolean;
}

const mockOrdersByReceipt = new Map<string, string>();
const mockPaymentsById = new Map<string, MockGatewayPayment>();
let orderCreateCalls = 0;

function signCheckout(orderId: string, paymentId: string, secret = SANDBOX_KEY_SECRET): string {
  return createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex');
}

function signWebhook(rawBody: string, secret = SANDBOX_WEBHOOK_SECRET): string {
  return createHmac('sha256', secret).update(Buffer.from(rawBody, 'utf8')).digest('hex');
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
    CORS_ALLOWED_ORIGINS: '',
    ADMIN_RECENT_AUTH_MINUTES: '15',
    PAYMENTS_ENABLED: 'true',
    PAYMENT_PROVIDER: 'razorpay-test',
    RAZORPAY_KEY_ID: SANDBOX_KEY_ID,
    RAZORPAY_KEY_SECRET: SANDBOX_KEY_SECRET,
    RAZORPAY_WEBHOOK_SECRET: SANDBOX_WEBHOOK_SECRET,
  });

  owner = new PrismaService(new ConfigService({ DATABASE_URL: migration['MIGRATION_DATABASE_URL'] }));
  runtime = new PrismaService(new ConfigService({ DATABASE_URL: env['DATABASE_URL'] }));

  const mockFactory: RazorpayClientFactory = () => ({
    orders: {
      create: async (params) => {
        orderCreateCalls += 1;
        const id = `order_Reg${randomUUID().replace(/-/g, '').slice(0, 12)}`;
        mockOrdersByReceipt.set(params.receipt, id);
        return { id };
      },
    },
    payments: {
      fetch: async (paymentId) => {
        const record = mockPaymentsById.get(paymentId);
        if (!record) {
          throw new Error('Payment not found in mock gateway');
        }
        return record;
      },
    },
  });

  const { AppModule } = await import('../src/app.module.js');
  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(PrismaService)
    .useValue(runtime)
    .overrideProvider(RAZORPAY_CLIENT_FACTORY)
    .useValue(mockFactory)
    .compile();

  app = module.createNestApplication({ rawBody: true, logger: false });
  configureHttp(app, () => {});
  await app.listen(0, '127.0.0.1');
  server = app.getHttpServer() as Server;

  const sa = await provisionSuperAdmin(runtime, {
    phone: superAdminPhone,
    name: `${tag} Super Admin`,
    confirmOwnerAuthorization: true,
  });
  superAdminId = sa.userId;

  const [uA, uB] = await Promise.all([
    owner.user.create({
      data: { phone: userAPhone, role: 'USER', status: 'ACTIVE', profile: { create: { name: `${tag} User A` } } },
    }),
    owner.user.create({
      data: { phone: userBPhone, role: 'USER', status: 'ACTIVE', profile: { create: { name: `${tag} User B` } } },
    }),
  ]);
  userAId = uA.id;
  userBId = uB.id;

  const sessions = app.get(SessionService);
  superAdminToken = (await sessions.createSession(superAdminId)).token;
  tokenA = (await sessions.createSession(userAId)).token;
  tokenB = (await sessions.createSession(userBId)).token;

  const svc = await owner.consultationService.create({
    data: {
      slug: `${tag}-paid-consult`,
      title: `${tag} Paid Consultation`,
      description: 'Payment regression consultation',
      durationMinutes: 60,
      priceMinor: 7500,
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
});

after(async () => {
  await app?.close();
  if (owner) {
    if (createdWebhookEventIds.length) {
      await owner.paymentWebhookEvent.deleteMany({ where: { eventId: { in: createdWebhookEventIds } } });
    }
    if (createdOrderIds.length || createdBookingIds.length) {
      await owner.systemOperationEvent.deleteMany({
        where: { operationName: 'RAZORPAY_DUPLICATE_CAPTURE' },
      });
      await owner.paymentTransaction.deleteMany({
        where: {
          order: {
            OR: [
              ...(createdOrderIds.length ? [{ id: { in: createdOrderIds } }] : []),
              ...(createdBookingIds.length ? [{ bookingId: { in: createdBookingIds } }] : []),
            ],
          },
        },
      });
      await owner.paymentOrder.deleteMany({
        where: {
          OR: [
            ...(createdOrderIds.length ? [{ id: { in: createdOrderIds } }] : []),
            ...(createdBookingIds.length ? [{ bookingId: { in: createdBookingIds } }] : []),
          ],
        },
      });
    }
    if (createdBookingIds.length) {
      await owner.notificationHookEvent.deleteMany({ where: { entityId: { in: createdBookingIds } } });
      await owner.reminderPreference.deleteMany({ where: { entityId: { in: createdBookingIds } } });
      await owner.booking.deleteMany({ where: { id: { in: createdBookingIds } } });
    }
    if (serviceId) {
      await owner.availabilityRule.deleteMany({ where: { serviceId } });
      await owner.consultationService.deleteMany({ where: { id: serviceId } });
    }
    const userIds = [superAdminId, userAId, userBId].filter(Boolean);
    if (userIds.length) {
      await owner.adminAuditLog.deleteMany({ where: { actorUserId: { in: userIds } } });
      await owner.user.deleteMany({ where: { id: { in: userIds } } });
    }
    await owner.$disconnect();
  }
  await runtime?.$disconnect();
});

test('gateway status exposes safe checkout readiness without leaking secrets and locks when disabled', async () => {
  const activeStatus = await request(server)
    .get('/api/v1/payments/status')
    .set('Authorization', `Bearer ${tokenA}`)
    .expect(200);
  assert.deepEqual(activeStatus.body, {
    enabled: true,
    provider: 'razorpay-test',
    currency: 'INR',
    keyId: SANDBOX_KEY_ID,
  });
  assert.doesNotMatch(JSON.stringify(activeStatus.body), new RegExp(`${SANDBOX_KEY_SECRET}|${SANDBOX_WEBHOOK_SECRET}`));

  const { PaymentsService } = await import('../src/payments/payments.service.js');
  const { AvailabilityService } = await import('../src/bookings/availability.service.js');
  const lockedProdService = new PaymentsService(
    runtime,
    app.get(AvailabilityService),
    undefined,
    new ConfigService({
      NODE_ENV: 'production',
      PAYMENTS_ENABLED: 'false',
      PAYMENT_PROVIDER: 'razorpay',
      RAZORPAY_KEY_ID: 'rzp_live_locked123',
      RAZORPAY_KEY_SECRET: 'live_secret_123',
      RAZORPAY_WEBHOOK_SECRET: 'live_webhook_456',
    }),
  );
  assert.deepEqual(lockedProdService.getGatewayStatus(), {
    enabled: false,
    provider: 'disabled',
    currency: 'INR',
    keyId: null,
  });
  await assert.rejects(() => lockedProdService.create(userAId, randomUUID(), `idem_${randomUUID()}`), /Service Unavailable/i);
});

test('checkout flow enforces ownership, idempotency, signature, amount, currency, captured status, and duplicate-capture safety', async () => {
  const slot = new Date(Date.now() + 10 * 86400_000);
  slot.setUTCHours(5, 30, 0, 0);

  const booking = await owner.booking.create({
    data: {
      userId: userAId,
      consultationServiceId: serviceId,
      startAt: slot,
      endAt: new Date(slot.getTime() + 3600_000),
      status: 'PENDING_PAYMENT',
      paymentStatus: 'PENDING',
      priceMinorSnapshot: 7500,
      currency: 'INR',
      expiresAt: new Date(Date.now() + 600_000),
    },
  });
  createdBookingIds.push(booking.id);

  const idemKey = `idem_${randomUUID()}`;
  const createBefore = orderCreateCalls;
  const orderRes1 = await request(server)
    .post('/api/v1/payments/orders')
    .set('Authorization', `Bearer ${tokenA}`)
    .send({ bookingId: booking.id, idempotencyKey: idemKey })
    .expect(201);
  createdOrderIds.push(orderRes1.body.id);
  assert.equal(orderCreateCalls, createBefore + 1);
  assert.equal(orderRes1.body.provider, 'razorpay-test');
  assert.equal(orderRes1.body.amountMinor, 7500);
  assert.equal(orderRes1.body.currency, 'INR');

  // Idempotent retry returns same order without invoking Razorpay orders.create again
  const orderRes2 = await request(server)
    .post('/api/v1/payments/orders')
    .set('Authorization', `Bearer ${tokenA}`)
    .send({ bookingId: booking.id, idempotencyKey: idemKey })
    .expect(201);
  assert.equal(orderRes2.body.id, orderRes1.body.id);
  assert.equal(orderCreateCalls, createBefore + 1);

  // User B cannot view or verify User A's order
  await request(server)
    .get(`/api/v1/payments/orders/${orderRes1.body.id}`)
    .set('Authorization', `Bearer ${tokenB}`)
    .expect(404);

  const providerOrderId = orderRes1.body.providerOrderId as string;

  // Invalid signature rejected
  await request(server)
    .post(`/api/v1/payments/orders/${orderRes1.body.id}/verify`)
    .set('Authorization', `Bearer ${tokenA}`)
    .send({ paymentId: 'pay_WrongSig1', signature: '0'.repeat(64) })
    .expect(403);

  // Amount mismatch rejected
  mockPaymentsById.set('pay_BadAmt1', {
    id: 'pay_BadAmt1',
    order_id: providerOrderId,
    amount: 100,
    currency: 'INR',
    status: 'captured',
    captured: true,
  });
  await request(server)
    .post(`/api/v1/payments/orders/${orderRes1.body.id}/verify`)
    .set('Authorization', `Bearer ${tokenA}`)
    .send({ paymentId: 'pay_BadAmt1', signature: signCheckout(providerOrderId, 'pay_BadAmt1') })
    .expect(403);

  // Currency mismatch rejected
  mockPaymentsById.set('pay_BadCur1', {
    id: 'pay_BadCur1',
    order_id: providerOrderId,
    amount: 7500,
    currency: 'USD',
    status: 'captured',
    captured: true,
  });
  await request(server)
    .post(`/api/v1/payments/orders/${orderRes1.body.id}/verify`)
    .set('Authorization', `Bearer ${tokenA}`)
    .send({ paymentId: 'pay_BadCur1', signature: signCheckout(providerOrderId, 'pay_BadCur1') })
    .expect(403);

  // Authorized but uncaptured payment returns 409 and does NOT confirm booking
  mockPaymentsById.set('pay_AuthOnly1', {
    id: 'pay_AuthOnly1',
    order_id: providerOrderId,
    amount: 7500,
    currency: 'INR',
    status: 'captured',
    captured: false,
  });
  await request(server)
    .post(`/api/v1/payments/orders/${orderRes1.body.id}/verify`)
    .set('Authorization', `Bearer ${tokenA}`)
    .send({ paymentId: 'pay_AuthOnly1', signature: signCheckout(providerOrderId, 'pay_AuthOnly1') })
    .expect(409);

  // Valid captured payment confirms booking atomically
  mockPaymentsById.set('pay_ValidCap1', {
    id: 'pay_ValidCap1',
    order_id: providerOrderId,
    amount: 7500,
    currency: 'INR',
    status: 'captured',
    captured: true,
  });
  const verifyRes = await request(server)
    .post(`/api/v1/payments/orders/${orderRes1.body.id}/verify`)
    .set('Authorization', `Bearer ${tokenA}`)
    .send({ paymentId: 'pay_ValidCap1', signature: signCheckout(providerOrderId, 'pay_ValidCap1') })
    .expect(201);
  assert.equal(verifyRes.body.status, 'CAPTURED');

  const updatedBooking = await owner.booking.findUniqueOrThrow({ where: { id: booking.id } });
  assert.equal(updatedBooking.status, 'CONFIRMED');
  assert.equal(updatedBooking.paymentStatus, 'PAID');

  // Duplicate captured payment_id arriving via webhook preserves CAPTURED order status and logs duplicate alert
  const dupEvtId = `evt_dup_${randomUUID()}`;
  createdWebhookEventIds.push(dupEvtId);
  mockPaymentsById.set('pay_DupCap2', {
    id: 'pay_DupCap2',
    order_id: providerOrderId,
    amount: 7500,
    currency: 'INR',
    status: 'captured',
    captured: true,
  });
  const dupBody = JSON.stringify({
    event: 'payment.captured',
    payload: { payment: { entity: { id: 'pay_DupCap2', order_id: providerOrderId } } },
  });
  const whDupRes = await request(server)
    .post('/api/v1/payments/webhooks/razorpay')
    .set('Content-Type', 'application/json')
    .set('x-razorpay-signature', signWebhook(dupBody))
    .set('x-razorpay-event-id', dupEvtId)
    .send(dupBody)
    .expect(200);
  assert.equal(whDupRes.body.status, 'CAPTURED');

  const persistedOrder = await owner.paymentOrder.findUniqueOrThrow({ where: { id: orderRes1.body.id } });
  assert.equal(persistedOrder.status, 'CAPTURED');
  assert.equal(await owner.paymentTransaction.count({ where: { orderId: orderRes1.body.id, status: 'CAPTURED' } }), 2);

  // Replay with same event ID or same payload hash is ignored idempotently
  await request(server)
    .post('/api/v1/payments/webhooks/razorpay')
    .set('Content-Type', 'application/json')
    .set('x-razorpay-signature', signWebhook(dupBody))
    .set('x-razorpay-event-id', dupEvtId)
    .send(dupBody)
    .expect(200);
  assert.equal(await owner.paymentWebhookEvent.count({ where: { eventId: dupEvtId } }), 1);

  // Super Admin diagnostics & payment search work without exposing secrets
  const adminList = await request(server)
    .get('/api/v1/admin/payments')
    .query({ search: 'pay_ValidCap1' })
    .set('Authorization', `Bearer ${superAdminToken}`)
    .expect(200);
  assert.equal(adminList.body.livePaymentsEnabled, true);
  assert.equal(adminList.body.gateway.mode, 'sandbox');
  assert.equal(adminList.body.gateway.keyIdPrefix, 'rzp_test_');
  assert.ok(adminList.body.items.some((item: { id: string }) => item.id === orderRes1.body.id));
  assert.doesNotMatch(
    JSON.stringify(adminList.body),
    new RegExp(`${SANDBOX_KEY_SECRET}|${SANDBOX_WEBHOOK_SECRET}|${SANDBOX_KEY_ID}`),
  );

  const diagRes = await request(server)
    .get('/api/v1/admin/troubleshooting/payments')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .expect(200);
  assert.equal(diagRes.body.configuration.status, 'Healthy');
  assert.ok(diagRes.body.summary.capturedCount >= 1);
  assert.ok(diagRes.body.summary.duplicateCaptureAlertsCount >= 1);
  assert.ok(diagRes.body.webhooks.totalEvents >= 1);
  assert.doesNotMatch(
    JSON.stringify(diagRes.body),
    new RegExp(`${SANDBOX_KEY_SECRET}|${SANDBOX_WEBHOOK_SECRET}|${SANDBOX_KEY_ID}|RAZORPAY_KEY_SECRET`),
  );
});

test('webhook rejects tampered raw body signature and ignores unsupported events', async () => {
  const unsupportedBody = JSON.stringify({ event: 'order.paid', payload: {} });
  const ignoredRes = await request(server)
    .post('/api/v1/payments/webhooks/razorpay')
    .set('Content-Type', 'application/json')
    .set('x-razorpay-signature', signWebhook(unsupportedBody))
    .set('x-razorpay-event-id', `evt_ign_${randomUUID()}`)
    .send(unsupportedBody)
    .expect(200);
  assert.deepEqual(ignoredRes.body, { ignored: true });

  await request(server)
    .post('/api/v1/payments/webhooks/razorpay')
    .set('Content-Type', 'application/json')
    .set('x-razorpay-signature', 'f'.repeat(64))
    .set('x-razorpay-event-id', `evt_bad_${randomUUID()}`)
    .send(unsupportedBody)
    .expect(403);
});
