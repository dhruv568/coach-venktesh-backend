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
let tokenA: string;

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
    await owner.booking.deleteMany({ where: { userId: { in: userIds } } });
    await owner.availabilityRule.deleteMany({ where: { serviceId: { in: serviceIds } } });
    await owner.consultationService.deleteMany({ where: { id: { in: serviceIds } } });
    await owner.otpChallenge.deleteMany({ where: { phone: { in: [phoneA, phoneB] } } });
    await owner.user.deleteMany({ where: { id: { in: userIds } } });
    await owner.$disconnect();
  }
  await runtime?.$disconnect();
});

// Regression expectations: these must reject before payment fulfillment is safe.
test('B5 prerequisite: booking must reject a time outside configured working hours', async () => {
  const slot = new Date(Date.now() + 40 * 86400000);
  slot.setUTCHours(18, 0, 0, 0); // 23:30 Kolkata; configured hours are 09:00–18:00.
  const result = await request(server).post('/api/v1/bookings')
    .set('Authorization', auth(tokenA))
    .send({ consultationServiceId: ids.paidService, startAt: slot.toISOString() });
  assert.ok([400, 409].includes(result.status), `Expected rejection, received HTTP ${result.status}, status=${result.body.status}`);
});

test('B5 prerequisite: booking must reject a full-day availability block', async () => {
  const slot = new Date(Date.now() + 41 * 86400000);
  slot.setUTCHours(5, 30, 0, 0); // 11:00 Kolkata, normally valid.
  const day = new Date(slot); day.setUTCHours(0, 0, 0, 0);
  await owner.availabilityOverride.create({ data: {
    serviceId: ids.paidService, overrideDate: day, isUnavailable: true,
    reason: 'B5 isolated regression fixture',
  } });
  const available = await request(server)
    .get(`/api/v1/consultations/${ids.paidService}/availability`)
    .query({ from: day.toISOString(), to: new Date(day.getTime() + 86400000 - 1).toISOString() }).expect(200);
  assert.equal(available.body.slots.length, 0);
  const result = await request(server).post('/api/v1/bookings')
    .set('Authorization', auth(tokenA))
    .send({ consultationServiceId: ids.paidService, startAt: slot.toISOString() });
  assert.ok([400, 409].includes(result.status), `Availability returns zero slots but booking received HTTP ${result.status}, status=${result.body.status}`);
});

test('B5 prerequisite: rescheduling must reject a time outside configured working hours', async () => {
  const slot = new Date(Date.now() + 42 * 86400000);
  slot.setUTCHours(5, 30, 0, 0);
  const created = await request(server).post('/api/v1/bookings')
    .set('Authorization', auth(tokenA))
    .send({ consultationServiceId: ids.paidService, startAt: slot.toISOString() }).expect(201);
  const outside = new Date(slot); outside.setUTCHours(18, 0, 0, 0);
  const result = await request(server).post(`/api/v1/bookings/${created.body.id}/reschedule`)
    .set('Authorization', auth(tokenA)).send({ newStartAt: outside.toISOString() });
  assert.ok([400, 409].includes(result.status), `Expected rejection, received HTTP ${result.status}, status=${result.body.status}`);
});


