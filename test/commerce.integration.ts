import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { Server } from 'node:http';
import { configureHttp } from '../src/common/http.js';
import { SessionService } from '../src/auth/services/session.service.js';
import { StoreVerifier } from '../src/commerce/store-verifier.js';
import { PlatformStoreVerifier } from '../src/commerce/platform-store-verifier.js';
import 'reflect-metadata';
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import dotenv from 'dotenv';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../src/database/prisma.service.js';
import { CommerceService } from '../src/commerce/commerce.service.js';
import { NotificationHooksService } from '../src/notifications/notification-hooks.service.js';
import { SimulatedStoreVerifier, UnconfiguredStoreVerifier, type VerifiedPurchase } from '../src/commerce/store-verifier.js';
import { LearningService } from '../src/courses/learning.service.js';
import { receiptPdf } from '../src/commerce/receipt.js';
let db: PrismaService, commerce: CommerceService;
let app: INestApplication, server: Server, token: string, otherToken: string, adminToken: string;
const proofs = new Map<string, VerifiedPurchase>();
const uid = randomUUID(), other = randomUUID(), courseId = randomUUID(), sessionId = randomUUID();
let courseProduct = '', liveProduct = '';
before(async () => {
  assert.ok(process.env.LOCAL_REGRESSION_DATABASE?.startsWith('regression_'), 'Use isolated regression runner');
  const env = dotenv.parse(readFileSync('.env.migration'));
  db = new PrismaService(new ConfigService({ DATABASE_URL: env.MIGRATION_DATABASE_URL }));
  await db.$connect();
  commerce = new CommerceService(db, new SimulatedStoreVerifier(proofs), new NotificationHooksService(db));
  await db.user.createMany({ data: [{ id: uid, phone: '+919876543201' }, { id: other, phone: '+919876543202' }] });
  const category = await db.category.create({ data: { name: 'Commerce test', slug: randomUUID(), description: 'Fixture' } });
  await db.course.create({ data: { id: courseId, categoryId: category.id, title: 'Test course', slug: randomUUID(), shortDescription: 'Test', fullDescription: 'Test', instructorName: 'Test', priceMinor: 10000, durationSeconds: 60, validityDays: 30, publicationStatus: 'PUBLISHED' } });
  await db.liveSession.create({ data: { id: sessionId, title: 'Test class', slug: randomUUID(), description: 'Test', instructorName: 'Test', startAt: new Date(Date.now()+86400000), endAt: new Date(Date.now()+90000000), durationMinutes: 60, capacity: 1, accessType: 'PAID', publicationStatus: 'PUBLISHED', priceMinor: 10000 } });
  courseProduct = (await db.billingProduct.create({ data: { provider: 'apple', productId: 'test.course', purchaseKind: 'CONSUMABLE', courseId, amountMinor: 10000, currency: 'INR', active: true } })).id;
  liveProduct = (await db.billingProduct.create({ data: { provider: 'google-play', productId: 'test.live', purchaseKind: 'CONSUMABLE', liveSessionId: sessionId, amountMinor: 10000, currency: 'INR', active: true } })).id;
  const admin = await db.user.create({ data: { phone: '+919876543203', role: 'SUPER_ADMIN' } });
  const sessions = new SessionService(db);
  token = (await sessions.createSession(uid)).token;
  otherToken = (await sessions.createSession(other)).token;
  adminToken = (await sessions.createSession(admin.id)).token;
  process.env.PORT = '3000';
  const { AppModule } = await import('../src/app.module.js');
  const verifier = new SimulatedStoreVerifier(proofs);
  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(PrismaService).useValue(db)
    .overrideProvider(StoreVerifier).useValue(verifier)
    .overrideProvider(PlatformStoreVerifier).useValue({
      verify: verifier.verify.bind(verifier),
      appleNotification: async (signed: string) => { if (signed !== 'signed-test-event') throw new Error('Invalid signature'); return { eventId: 'test-notification', proof: 'verified-course' }; },
      authenticateGoogleNotification: async () => { throw new Error('Invalid Google JWT'); },
    }).compile();
  app = module.createNestApplication({ logger: false }); configureHttp(app, () => {}); await app.listen(0, '127.0.0.1'); server = app.getHttpServer() as Server;

});
after(async () => { await app?.close(); await db?.$disconnect(); });
function proof(key: string, productId: string, userId: string = uid, state: VerifiedPurchase['state'] = 'PURCHASED') { proofs.set(key, { transactionId: key, productId, accountId: userId, amountMinor: 10000, currency: 'INR', state }); return key; }
test('store verification fails closed when unconfigured', async () => { await assert.rejects(new UnconfiguredStoreVerifier().verify('apple', 'client-success')); });
test('course verification, ownership, duplicate protection, receipt and expiry', async () => {
  const order = await commerce.create(uid, courseProduct, 'course-order-1');
  assert.equal((await commerce.create(uid, courseProduct, 'course-order-1')).id, order.id);
  await assert.rejects(commerce.create(uid, courseProduct, 'course-order-2'));
  await assert.rejects(commerce.get(other, order.id));
  await assert.rejects(commerce.verify(uid, order.id, 'invalid'));
  await assert.rejects(new LearningService(db).requireAccess(db, uid, courseId));
  proof('pending-course', 'test.course', uid, 'PENDING');
  assert.equal((await commerce.verify(uid, order.id, 'pending-course')).status, 'PENDING');
  proof('wrong-owner', 'test.course', other);
  await assert.rejects(commerce.verify(uid, order.id, 'wrong-owner'));
  const token = proof('verified-course', 'test.course');
  assert.equal((await commerce.verify(uid, order.id, token)).status, 'CAPTURED');
  assert.equal((await commerce.verify(uid, order.id, token)).status, 'CAPTURED');
  assert.equal(await db.paymentTransaction.count({ where: { orderId: order.id } }), 1);
  assert.equal(await db.notificationHookEvent.count({ where: { dedupeKey: `commerce:${order.id}` } }), 1);
  const completed = await commerce.get(uid, order.id);
  assert.ok(completed.receipt);
  const pdf = await receiptPdf(completed.receipt, completed.status);
  assert.equal(pdf.subarray(0,4).toString(), '%PDF');
  await new LearningService(db).requireAccess(db, uid, courseId);
  await assert.rejects(commerce.create(uid, courseProduct, 'already-owned'));
  await db.enrollment.update({ where: { userId_courseId: { userId: uid, courseId } }, data: { expiresAt: new Date(Date.now()-1000) } });
  await assert.rejects(new LearningService(db).requireAccess(db, uid, courseId));
});
test('concurrent holds never exceed capacity; expired holds and late verification reconcile', async () => {
  const results = await Promise.allSettled([commerce.create(uid, liveProduct, 'live-user-one'), commerce.create(other, liveProduct, 'live-user-two')]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const held = results.find(r => r.status === 'fulfilled');
  assert.ok(held?.status === 'fulfilled');
  const order = held.value;
  assert.equal((await commerce.availability(sessionId)).available, 0);
  await db.seatReservation.update({ where: { orderId: order.id }, data: { expiresAt: new Date(Date.now()-1000) } });
  assert.equal((await commerce.availability(sessionId)).available, 1);
  const late = proof('late-payment', 'test.live', order.userId);
  assert.equal((await commerce.verify(order.userId, order.id, late)).status, 'RECONCILIATION_REQUIRED');
  assert.equal(await db.liveSessionRegistration.count({ where: { sessionId } }), 0);
});
test('valid live purchase confirms one seat and prevents capacity reduction', async () => {
  const order = await commerce.create(uid, liveProduct, 'live-confirmed');
  assert.equal((await commerce.verify(uid, order.id, proof('valid-live', 'test.live'))).status, 'CAPTURED');
  assert.equal((await commerce.availability(sessionId)).confirmed, 1);
  await assert.rejects(commerce.create(other, liveProduct, 'live-full'));
  await assert.rejects(db.liveSession.update({ where: { id: sessionId }, data: { capacity: 0 } }));
  proofs.set('valid-live', { ...proofs.get('valid-live')!, state: 'REFUNDED' });
  assert.equal((await commerce.verify(uid, order.id, 'valid-live')).status, 'REFUNDED');
  await commerce.verify(uid, order.id, 'valid-live');
  assert.equal(await db.paymentRefund.count(), 1);
  assert.equal((await commerce.availability(sessionId)).available, 1);
});
test('cancelled order cannot grant access even if a payment later succeeds', async () => {
  const order = await commerce.create(other, liveProduct, 'cancelled-live');
  await commerce.cancel(other, order.id);
  assert.equal((await commerce.availability(sessionId)).available, 1);
  assert.equal((await commerce.verify(other, order.id, proof('cancelled-paid', 'test.live', other))).status, 'RECONCILIATION_REQUIRED');
});


test('HTTP endpoints enforce ownership, role checks and verified receipt downloads', async () => {
  await request(server).get('/api/v1/commerce/orders').expect(401);
  await request(server).get('/api/v1/admin/commerce/metrics').set('Authorization', `Bearer ${token}`).expect(403);
  const order = await db.paymentOrder.findUniqueOrThrow({ where: { userId_idempotencyKey: { userId: uid, idempotencyKey: 'course-order-1' } } });
  await request(server).get(`/api/v1/commerce/orders/${order.id}/receipt.pdf`).set('Authorization', `Bearer ${otherToken}`).expect(404);
  const receipt = await request(server).get(`/api/v1/commerce/orders/${order.id}/receipt.pdf`).set('Authorization', `Bearer ${token}`).expect(200);
  assert.match(receipt.headers['content-type'] ?? '', /application\/pdf/);
  const metrics = await request(server).get('/api/v1/admin/commerce/metrics').set('Authorization', `Bearer ${adminToken}`).expect(200);
  assert.equal(metrics.body.coursePurchases, 1);
  assert.equal(metrics.body.revenue.find((r: { purpose: string }) => r.purpose === 'COURSE')._sum.amountMinor, 10000);
});
test('duplicate authenticated store notifications cannot duplicate transactions or notifications', async () => {
  const first = await request(server).post('/api/v1/commerce/notifications/apple').send({ signedPayload: 'signed-test-event' }).expect(200);
  assert.equal(first.body.status, 'CAPTURED');
  const second = await request(server).post('/api/v1/commerce/notifications/apple').send({ signedPayload: 'signed-test-event' }).expect(200);
  assert.equal(second.body.duplicate, true);
  assert.equal(await db.paymentWebhookEvent.count({ where: { provider: 'apple', eventId: 'test-notification' } }), 1);
});

test('non-UUID restore account token fails closed and old live refund preserves newer verified seat', async () => {
  proof('non-uuid-account', 'test.course', 'not-a-uuid');
  await assert.rejects(commerce.restore(uid, 'apple', 'non-uuid-account'));

  const firstOrder = await commerce.create(uid, liveProduct, 'live-rebuy-1');
  assert.equal((await commerce.verify(uid, firstOrder.id, proof('live-rebuy-p1', 'test.live', uid))).status, 'CAPTURED');

  // Simulate an older refunded purchase on the same session while user has an active newer verified purchase
  const olderOrder = await db.paymentOrder.create({
    data: {
      userId: uid,
      purpose: 'LIVE_SESSION',
      liveSessionId: sessionId,
      billingProductId: liveProduct,
      provider: 'google-play',
      amountMinor: 10000,
      currency: 'INR',
      status: 'CAPTURED',
      verifiedAt: new Date(Date.now() - 60000),
      fulfilledAt: new Date(Date.now() - 60000),
      idempotencyKey: 'older-live-order',
    },
  });
  await db.paymentTransaction.create({
    data: {
      orderId: olderOrder.id,
      provider: 'google-play',
      providerPaymentId: 'older-live-tx',
      amountMinor: 10000,
      currency: 'INR',
      status: 'CAPTURED',
      verifiedAt: new Date(Date.now() - 60000),
    },
  });
  proofs.set('older-live-tx', {
    transactionId: 'older-live-tx',
    productId: 'test.live',
    accountId: uid,
    amountMinor: 10000,
    currency: 'INR',
    state: 'REFUNDED',
  });
  assert.equal((await commerce.verify(uid, olderOrder.id, 'older-live-tx')).status, 'REFUNDED');
  const activeReg = await db.liveSessionRegistration.findUnique({ where: { userId_sessionId: { userId: uid, sessionId } } });
  assert.equal(activeReg?.status, 'REGISTERED');

  const hist = await commerce.history(uid);
  const refundedItem = hist.find((h) => h.id === olderOrder.id);
  assert.equal(refundedItem?.paymentStatus, 'REFUNDED');
});


test('checkout listing rejects price/type misconfiguration before creating an order', async () => {
  const product = await db.billingProduct.findUniqueOrThrow({ where: { id: courseProduct } });
  try {
    await db.billingProduct.update({ where: { id: courseProduct }, data: { amountMinor: 1 } });
    let listed = await commerce.products(courseId);
    assert.equal(listed.find(p => p.id === courseProduct)?.checkoutUnavailableReason, 'PRICE_CONFIGURATION');
    await db.billingProduct.update({ where: { id: courseProduct }, data: { amountMinor: product.amountMinor, purchaseKind: 'NON_CONSUMABLE' } });
    listed = await commerce.products(courseId);
    assert.equal(listed.find(p => p.id === courseProduct)?.checkoutUnavailableReason, 'PRODUCT_TYPE_CONFIGURATION');
    const disabled = new CommerceService(db, new UnconfiguredStoreVerifier(), new NotificationHooksService(db));
    listed = await disabled.products(courseId);
    assert.equal(listed.find(p => p.id === courseProduct)?.checkoutAvailable, false);
    assert.equal(listed.find(p => p.id === courseProduct)?.checkoutUnavailableReason, 'STORE_NOT_CONFIGURED');
  } finally {
    await db.billingProduct.update({ where: { id: courseProduct }, data: { amountMinor: product.amountMinor, purchaseKind: product.purchaseKind } });
  }
});
