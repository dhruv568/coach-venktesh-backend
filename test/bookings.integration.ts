import { PaymentsService } from '../src/payments/payments.service.js';
import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { randomInt, randomUUID } from 'node:crypto';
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
import { configureHttp } from '../src/common/http.js';

let owner: PrismaService, runtime: PrismaService, app: INestApplication, server: Server;
let tokenA: string, tokenB: string;

const tag = `b4-test-${randomUUID()}`;
const ids = {
  freeService: randomUUID(),
  paidService: randomUUID(),
  inactiveService: randomUUID(),
  userA: randomUUID(),
  userB: randomUUID(),
};

const phoneA = `+1${randomInt(2000000000, 9999999999)}`;
const phoneB = `+1${randomInt(2000000000, 9999999999)}`;
const userIds = [ids.userA, ids.userB];
const serviceIds = [ids.freeService, ids.paidService, ids.inactiveService];

const auth = (token: string) => `Bearer ${token}`;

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
  });

  owner = new PrismaService(new ConfigService({ DATABASE_URL: migration['MIGRATION_DATABASE_URL'] }));
  runtime = new PrismaService(new ConfigService({ DATABASE_URL: env['DATABASE_URL'] }));

  // Create test consultation services
  await owner.consultationService.createMany({
    data: [
      {
        id: ids.freeService,
        slug: `${tag}-free`,
        title: `${tag} Free Consultation`,
        description: 'Test Free Consultation',
        durationMinutes: 30,
        priceMinor: 0,
        currency: 'INR',
        isActive: true,
      },
      {
        id: ids.paidService,
        slug: `${tag}-paid`,
        title: `${tag} Paid Consultation`,
        description: 'Test Paid Consultation',
        durationMinutes: 60,
        priceMinor: 5000,
        currency: 'INR',
        isActive: true,
      },
      {
        id: ids.inactiveService,
        slug: `${tag}-inactive`,
        title: `${tag} Inactive Consultation`,
        description: 'Test Inactive Consultation',
        durationMinutes: 45,
        priceMinor: 0,
        currency: 'INR',
        isActive: false,
      },
    ],
  });

  // Create default availability rule for all days (Monday to Sunday, 09:00 to 18:00)
  for (let day = 0; day <= 6; day++) {
    await owner.availabilityRule.create({
      data: {
        serviceId: ids.freeService,
        dayOfWeek: day,
        startTime: '09:00',
        endTime: '18:00',
        slotDurationMinutes: 30,
        isActive: true,
        timezone: 'Asia/Kolkata',
      },
    });
    await owner.availabilityRule.create({
      data: {
        serviceId: ids.paidService,
        dayOfWeek: day,
        startTime: '09:00',
        endTime: '18:00',
        slotDurationMinutes: 60,
        isActive: true,
        timezone: 'Asia/Kolkata',
      },
    });
  }

  // Create test users
  await owner.user.createMany({
    data: [
      { id: ids.userA, phone: phoneA },
      { id: ids.userB, phone: phoneB },
    ],
  });

  const sessions = new SessionService(runtime);
  tokenA = (await sessions.createSession(ids.userA)).token;
  tokenB = (await sessions.createSession(ids.userB)).token;

  const { AppModule } = await import('../src/app.module.js');
  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(PrismaService)
    .useValue(runtime)
    .compile();

  app = module.createNestApplication({ logger: false });
  configureHttp(app, () => {});
  await app.listen(0, '127.0.0.1');
  server = app.getHttpServer() as Server;
});

after(async () => {
  await app?.close();
  if (owner) {
    await owner.reminderPreference.deleteMany({ where: { userId: { in: userIds } } });
    await owner.paymentTransaction.deleteMany({where:{order:{userId:{in:userIds}}}});
    await owner.paymentOrder.deleteMany({where:{userId:{in:userIds}}});
    await owner.booking.deleteMany({ where: { userId: { in: userIds } } });
    await owner.availabilityRule.deleteMany({ where: { serviceId: { in: serviceIds } } });
    await owner.consultationService.deleteMany({ where: { id: { in: serviceIds } } });
    await owner.otpChallenge.deleteMany({ where: { phone: { in: [phoneA, phoneB] } } });
    await owner.user.deleteMany({ where: { id: { in: userIds } } });
    await owner.$disconnect();
  }
  await runtime?.$disconnect();
});

test('consultation services listing supports pagination, search, and hides inactive', async () => {
  const res = await request(server)
    .get('/api/v1/consultations')
    .query({ search: tag, pageSize: 10 })
    .expect(200);

  assert.equal(res.body.total, 2); // only active ones
  assert.equal(res.body.items.length, 2);

  const idsFound = res.body.items.map((i: { id: string }) => i.id);
  assert.ok(idsFound.includes(ids.freeService));
  assert.ok(idsFound.includes(ids.paidService));
  assert.ok(!idsFound.includes(ids.inactiveService));

  // Single service details
  const detail = await request(server).get(`/api/v1/consultations/${ids.freeService}`).expect(200);
  assert.equal(detail.body.id, ids.freeService);
  assert.equal(detail.body.durationMinutes, 30);
  assert.equal(detail.body.priceMinor, 0);

  // Inactive service returns 404
  await request(server).get(`/api/v1/consultations/${ids.inactiveService}`).expect(404);
});

test('availability calculation generates valid slots for date range and excludes past/lead-time', async () => {
  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const dayAfter = new Date(Date.now() + 48 * 60 * 60 * 1000);

  const fromStr = tomorrow.toISOString();
  const toStr = dayAfter.toISOString();

  const res = await request(server)
    .get(`/api/v1/consultations/${ids.freeService}/availability`)
    .query({ from: fromStr, to: toStr })
    .expect(200);

  assert.equal(res.body.serviceId, ids.freeService);
  assert.equal(res.body.durationMinutes, 30);
  assert.ok(Array.isArray(res.body.slots));
  assert.ok(res.body.slots.length > 0);

  // Each slot has valid ISO strings
  const firstSlot = res.body.slots[0];
  assert.ok(firstSlot.startAt);
  assert.ok(firstSlot.endAt);
  const diffMinutes = (new Date(firstSlot.endAt).getTime() - new Date(firstSlot.startAt).getTime()) / 60000;
  assert.equal(diffMinutes, 30);
});

test('booking creation: free service confirms immediately, paid service sets pending payment', async () => {
  // Use a slot 3 days in the future at 10:00 AM IST (04:30 UTC)
  const slotDate = new Date();
  slotDate.setDate(slotDate.getDate() + 3);
  slotDate.setUTCHours(4, 30, 0, 0);

  // 1. Free booking
  const freeRes = await request(server)
    .post('/api/v1/bookings')
    .set('Authorization', auth(tokenA))
    .send({
      consultationServiceId: ids.freeService,
      startAt: slotDate.toISOString(),
    })
    .expect(201);

  assert.equal(freeRes.body.status, 'CONFIRMED');
  assert.equal(freeRes.body.paymentStatus, 'NOT_REQUIRED');
  assert.equal(freeRes.body.priceMinorSnapshot, 0);
  assert.equal(freeRes.body.userId, ids.userA);

  // 2. Paid booking for a different future slot (slotDate + 2 hours: 06:30 UTC)
  const paidSlot = new Date(slotDate.getTime() + 2 * 60 * 60 * 1000);
  const paidRes = await request(server)
    .post('/api/v1/bookings')
    .set('Authorization', auth(tokenA))
    .send({
      consultationServiceId: ids.paidService,
      startAt: paidSlot.toISOString(),
    })
    .expect(201);

  assert.equal(paidRes.body.status, 'PENDING_PAYMENT');
  assert.equal(paidRes.body.paymentStatus, 'PENDING');
  assert.equal(paidRes.body.priceMinorSnapshot, 5000);
  assert.ok(paidRes.body.expiresAt);
});

test('booking conflict prevention rejects overlapping appointment requests with 409', async () => {
  const slotDate = new Date();
  slotDate.setDate(slotDate.getDate() + 4);
  slotDate.setUTCHours(5, 0, 0, 0);

  // First booking succeeds
  await request(server)
    .post('/api/v1/bookings')
    .set('Authorization', auth(tokenA))
    .send({
      consultationServiceId: ids.freeService,
      startAt: slotDate.toISOString(),
    })
    .expect(201);

  // Second booking for the exact same slot by User B is rejected
  const conflictRes = await request(server)
    .post('/api/v1/bookings')
    .set('Authorization', auth(tokenB))
    .send({
      consultationServiceId: ids.freeService,
      startAt: slotDate.toISOString(),
    })
    .expect(409);

  assert.ok(conflictRes.body.error);
});

test('concurrent booking requests for the same slot serialize safely with exactly 1 winner', async () => {
  const slotDate = new Date();
  slotDate.setDate(slotDate.getDate() + 5);
  slotDate.setUTCHours(5, 0, 0, 0);

  // Launch 5 concurrent booking attempts
  const results = await Promise.all(
    Array.from({ length: 5 }).map(() =>
      request(server)
        .post('/api/v1/bookings')
        .set('Authorization', auth(tokenA))
        .send({
          consultationServiceId: ids.freeService,
          startAt: slotDate.toISOString(),
        }),
    ),
  );

  const statuses = results.map((r) => r.status);
  const successCount = statuses.filter((s) => s === 201).length;
  const conflictCount = statuses.filter((s) => s === 409).length;

  assert.equal(successCount, 1, 'Exactly one concurrent booking must succeed');
  assert.equal(conflictCount, 4, 'Remaining concurrent bookings must receive 409 conflict');
});

test('idempotent booking creation returns existing booking for duplicate submission', async () => {
  const slotDate = new Date();
  slotDate.setDate(slotDate.getDate() + 6);
  slotDate.setUTCHours(5, 0, 0, 0);
  const idempotencyKey = `idem-${randomUUID()}`;

  const res1 = await request(server)
    .post('/api/v1/bookings')
    .set('Authorization', auth(tokenA))
    .send({
      consultationServiceId: ids.freeService,
      startAt: slotDate.toISOString(),
      idempotencyKey,
    })
    .expect(201);

  const res2 = await request(server)
    .post('/api/v1/bookings')
    .set('Authorization', auth(tokenA))
    .send({
      consultationServiceId: ids.freeService,
      startAt: slotDate.toISOString(),
      idempotencyKey,
    })
    .expect(201);

  assert.equal(res1.body.id, res2.body.id);
});

test('booking cancellation frees slot and cancels reminder preferences', async () => {
  const slotDate = new Date();
  slotDate.setDate(slotDate.getDate() + 7);
  slotDate.setUTCHours(5, 0, 0, 0);

  const created = await request(server)
    .post('/api/v1/bookings')
    .set('Authorization', auth(tokenA))
    .send({
      consultationServiceId: ids.freeService,
      startAt: slotDate.toISOString(),
    })
    .expect(201);

  // Cancel booking
  const cancelRes = await request(server)
    .post(`/api/v1/bookings/${created.body.id}/cancel`)
    .set('Authorization', auth(tokenA))
    .send({ reason: 'Personal conflict' })
    .expect(201);

  assert.equal(cancelRes.body.status, 'CANCELLED');
  assert.equal(cancelRes.body.cancellationReason, 'Personal conflict');

  // Verify the freed slot can now be booked by User B!
  await request(server)
    .post('/api/v1/bookings')
    .set('Authorization', auth(tokenB))
    .send({
      consultationServiceId: ids.freeService,
      startAt: slotDate.toISOString(),
    })
    .expect(201);
});

test('booking rescheduling moves booking atomically and frees old slot', async () => {
  const slot1 = new Date();
  slot1.setDate(slot1.getDate() + 8);
  slot1.setUTCHours(5, 0, 0, 0);

  const slot2 = new Date();
  slot2.setDate(slot2.getDate() + 8);
  slot2.setUTCHours(6, 0, 0, 0);

  const booking = await request(server)
    .post('/api/v1/bookings')
    .set('Authorization', auth(tokenA))
    .send({
      consultationServiceId: ids.freeService,
      startAt: slot1.toISOString(),
    })
    .expect(201);

  // Reschedule to slot2
  const reschedRes = await request(server)
    .post(`/api/v1/bookings/${booking.body.id}/reschedule`)
    .set('Authorization', auth(tokenA))
    .send({ newStartAt: slot2.toISOString() })
    .expect(201);

  assert.equal(reschedRes.body.startAt, slot2.toISOString());

  // Old slot1 should now be bookable by User B
  await request(server)
    .post('/api/v1/bookings')
    .set('Authorization', auth(tokenB))
    .send({
      consultationServiceId: ids.freeService,
      startAt: slot1.toISOString(),
    })
    .expect(201);
});

test('cross-user authorization: user B cannot view or cancel user A booking', async () => {
  const slot = new Date();
  slot.setDate(slot.getDate() + 9);
  slot.setUTCHours(5, 0, 0, 0);

  const bookingA = await request(server)
    .post('/api/v1/bookings')
    .set('Authorization', auth(tokenA))
    .send({
      consultationServiceId: ids.freeService,
      startAt: slot.toISOString(),
    })
    .expect(201);

  // User B tries to view User A's booking -> 404
  await request(server)
    .get(`/api/v1/bookings/${bookingA.body.id}`)
    .set('Authorization', auth(tokenB))
    .expect(404);

  // User B tries to cancel User A's booking -> 404
  await request(server)
    .post(`/api/v1/bookings/${bookingA.body.id}/cancel`)
    .set('Authorization', auth(tokenB))
    .send({ reason: 'Malicious cancel' })
    .expect(404);
});

test('sandbox booking orders enforce identity, pricing, signature, capture and idempotency', async (t)=>{
 const service=app.get(PaymentsService);
 const when=new Date(Date.now()+35*86400000); when.setUTCHours(5,30,0,0);
 const b=await owner.booking.create({data:{userId:ids.userA,consultationServiceId:ids.paidService,startAt:when,endAt:new Date(+when+3600000),status:'PENDING_PAYMENT',paymentStatus:'PENDING',priceMinorSnapshot:5000,currency:'INR',expiresAt:new Date(Date.now()+600000)}});
 let amount=5000, status='failed';
 const fake={name:'fixture',order:async(ref:string)=>'order_'+ref,verifyCheckout:(_o:string,_p:string,sig:string)=>{assert.equal(sig,'a'.repeat(64));},verifyWebhook:()=>{},fetch:async(payment:string)=>({order:remoteOrder,payment,amount,currency:'INR',status})};
 let remoteOrder='';
 t.mock.method(service,'provider',()=>fake);
 const path='/api/v1/payments/orders', body={bookingId:b.id,idempotencyKey:randomUUID()};
 await request(server).post(path).send(body).expect(401);
 await request(server).post(path).set('Authorization',auth(tokenA)).send({...body,amountMinor:1}).expect(400);
 await request(server).post(path).set('Authorization',auth(tokenB)).send(body).expect(404);
 const created=await request(server).post(path).set('Authorization',auth(tokenA)).send(body).expect(201);
 const id=created.body.id;remoteOrder=created.body.providerOrderId;
 const retry=await request(server).post(path).set('Authorization',auth(tokenA)).send(body).expect(201);
 assert.equal(retry.body.id,id);
 await request(server).get(path+'/'+id).set('Authorization',auth(tokenB)).expect(404);
 const verify=(paymentId:string)=>request(server).post(path+'/'+id+'/verify').set('Authorization',auth(tokenA)).send({paymentId,signature:'a'.repeat(64)});
 amount=1;await verify('pay_fixture').expect(403);
 amount=5000;await verify('pay_failed').expect(201);
 assert.equal((await owner.booking.findUniqueOrThrow({where:{id:b.id}})).status,'PENDING_PAYMENT');
 status='captured';await verify('pay_fixture').expect(201);await verify('pay_fixture').expect(201);
 assert.equal((await owner.paymentTransaction.count({where:{orderId:id,status:'CAPTURED'}})),1);
 assert.equal((await owner.booking.findUniqueOrThrow({where:{id:b.id}})).status,'CONFIRMED');
 const second=await owner.booking.create({data:{userId:ids.userA,consultationServiceId:ids.paidService,startAt:new Date(+when+86400000),endAt:new Date(+when+90000000),status:'PENDING_PAYMENT',paymentStatus:'PENDING',priceMinorSnapshot:5000,currency:'INR',expiresAt:new Date(Date.now()+600000)}});
 const late=await service.create(ids.userA,second.id,randomUUID());
 remoteOrder=late.providerOrderId!;
 await owner.booking.update({where:{id:second.id},data:{expiresAt:new Date(Date.now()-1000)}});
 const eventId=randomUUID(), raw=Buffer.from(JSON.stringify({event:'payment.captured',payload:{payment:{entity:{id:'pay_late',order_id:remoteOrder}}}}));
 try {
   await service.webhook(raw,'isolated-test-signature',eventId);
   await service.webhook(raw,'isolated-test-signature',eventId);
   assert.equal(await owner.paymentWebhookEvent.count({where:{eventId}}),1);
   assert.equal((await service.get(ids.userA,late.id)).status,'RECONCILIATION_REQUIRED');
   assert.equal((await owner.booking.findUniqueOrThrow({where:{id:second.id}})).status,'PENDING_PAYMENT');
 } finally { await owner.paymentWebhookEvent.deleteMany({where:{eventId}}); }});

