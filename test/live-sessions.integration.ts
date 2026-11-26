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

const tag = `b4-live-${randomUUID()}`;
const ids = {
  category: randomUUID(),
  course: randomUUID(),
  freeSession: randomUUID(),
  restrictedSession: randomUUID(),
  paidSession: randomUUID(),
  draftSession: randomUUID(),
  capacitySession: randomUUID(),
  consultation: randomUUID(),
  userA: randomUUID(),
  userB: randomUUID(),
};

const phoneA = `+1${randomInt(2000000000, 9999999999)}`;
const phoneB = `+1${randomInt(2000000000, 9999999999)}`;
const userIds = [ids.userA, ids.userB];
const sessionIds = [
  ids.freeSession,
  ids.restrictedSession,
  ids.paidSession,
  ids.draftSession,
  ids.capacitySession,
];

const auth = (token: string) => `Bearer ${token}`;

before(async () => {
  const env = dotenv.parse(readFileSync('.env'));
  const migration = dotenv.parse(readFileSync('.env.migration'));
  Object.assign(process.env, {
    NODE_ENV: 'test',
    PORT: '3000',
    DATABASE_URL: env['DATABASE_URL'],
    CORS_ALLOWED_ORIGINS: '',
  });

  owner = new PrismaService(new ConfigService({ DATABASE_URL: migration['MIGRATION_DATABASE_URL'] }));
  runtime = new PrismaService(new ConfigService({ DATABASE_URL: env['DATABASE_URL'] }));

  // Create course category and course for restricted session testing
  await owner.category.create({
    data: {
      id: ids.category,
      slug: `${tag}-cat`,
      name: `${tag} Category`,
      description: 'Test category',
    },
  });

  await owner.course.create({
    data: {
      id: ids.course,
      categoryId: ids.category,
      slug: `${tag}-course`,
      title: `${tag} Course`,
      shortDescription: 'Test course short',
      fullDescription: 'Test course full',
      instructorName: 'Test Instructor',
      priceMinor: 0,
      durationSeconds: 1200,
      publicationStatus: 'PUBLISHED',
    },
  });

  // Create test consultation for My Schedule integration test
  await owner.consultationService.create({
    data: {
      id: ids.consultation,
      slug: `${tag}-cons`,
      title: `${tag} Consultation for Schedule`,
      description: 'Test Consultation',
      durationMinutes: 45,
      priceMinor: 0,
      isActive: true,
    },
  });

  const now = new Date();
  const future1 = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const future2 = new Date(now.getTime() + 48 * 60 * 60 * 1000);
  const future3 = new Date(now.getTime() + 72 * 60 * 60 * 1000);

  // Create Live Sessions
  await owner.liveSession.createMany({
    data: [
      {
        id: ids.freeSession,
        slug: `${tag}-free-session`,
        title: `${tag} Free Meditation Session`,
        description: 'Guided reflection',
        instructorName: 'Dr. Venktesh',
        startAt: future1,
        endAt: new Date(future1.getTime() + 45 * 60 * 1000),
        durationMinutes: 45,
        capacity: 100,
        accessType: 'FREE',
        sessionStatus: 'SCHEDULED',
        publicationStatus: 'PUBLISHED',
        mediaProvider: 'SECRET_PROVIDER_INTERNAL',
        externalSessionReference: 'SECRET_MEETING_ID_12345',
      },
      {
        id: ids.restrictedSession,
        slug: `${tag}-restricted-session`,
        title: `${tag} Course Student Class`,
        description: 'Exclusive class for course members',
        instructorName: 'Dr. Venktesh',
        startAt: future2,
        endAt: new Date(future2.getTime() + 60 * 60 * 1000),
        durationMinutes: 60,
        capacity: 50,
        accessType: 'ENROLLMENT_RESTRICTED',
        sessionStatus: 'SCHEDULED',
        publicationStatus: 'PUBLISHED',
        courseId: ids.course,
      },
      {
        id: ids.paidSession,
        slug: `${tag}-paid-session`,
        title: `${tag} Paid Masterclass`,
        description: 'Deep dive masterclass',
        instructorName: 'Dr. Venktesh',
        startAt: future3,
        endAt: new Date(future3.getTime() + 90 * 60 * 1000),
        durationMinutes: 90,
        capacity: 20,
        accessType: 'PAID',
        sessionStatus: 'SCHEDULED',
        publicationStatus: 'PUBLISHED',
        priceMinor: 25000,
      },
      {
        id: ids.draftSession,
        slug: `${tag}-draft-session`,
        title: `${tag} Draft Session`,
        description: 'Draft internal session',
        instructorName: 'Dr. Venktesh',
        startAt: future1,
        endAt: new Date(future1.getTime() + 30 * 60 * 1000),
        durationMinutes: 30,
        capacity: 10,
        accessType: 'FREE',
        sessionStatus: 'SCHEDULED',
        publicationStatus: 'DRAFT',
      },
      {
        id: ids.capacitySession,
        slug: `${tag}-capacity-session`,
        title: `${tag} Tight Capacity Session`,
        description: 'Only 2 attendees allowed',
        instructorName: 'Dr. Venktesh',
        startAt: future2,
        endAt: new Date(future2.getTime() + 30 * 60 * 1000),
        durationMinutes: 30,
        capacity: 2, // Capacity = 2
        accessType: 'FREE',
        sessionStatus: 'SCHEDULED',
        publicationStatus: 'PUBLISHED',
      },
    ],
  });

  // Create users
  await owner.user.createMany({
    data: [
      { id: ids.userA, phone: phoneA },
      { id: ids.userB, phone: phoneB },
    ],
  });

  // Enroll User A in the course, User B remains unenrolled
  await owner.enrollment.create({
    data: {
      userId: ids.userA,
      courseId: ids.course,
      enrollmentStatus: 'ACTIVE',
      accessSource: 'FREE',
    },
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
    await owner.liveSessionRegistration.deleteMany({ where: { sessionId: { in: sessionIds } } });
    await owner.booking.deleteMany({ where: { userId: { in: userIds } } });
    await owner.consultationService.deleteMany({ where: { id: ids.consultation } });
    await owner.liveSession.deleteMany({ where: { id: { in: sessionIds } } });
    await owner.enrollment.deleteMany({ where: { userId: { in: userIds } } });
    await owner.course.deleteMany({ where: { id: ids.course } });
    await owner.category.deleteMany({ where: { id: ids.category } });
    await owner.otpChallenge.deleteMany({ where: { phone: { in: [phoneA, phoneB] } } });
    await owner.user.deleteMany({ where: { id: { in: userIds } } });
    await owner.$disconnect();
  }
  await runtime?.$disconnect();
});

test('live sessions catalogue exposes published sessions and hides draft and private credentials', async () => {
  const res = await request(server).get('/api/v1/live-sessions').expect(200);

  assert.ok(Array.isArray(res.body.items));
  const idsList = res.body.items.map((s: { id: string }) => s.id);

  assert.ok(idsList.includes(ids.freeSession));
  assert.ok(idsList.includes(ids.restrictedSession));
  assert.ok(idsList.includes(ids.paidSession));
  assert.ok(!idsList.includes(ids.draftSession)); // DRAFT is hidden

  // Verify redaction of sensitive credentials
  const freeSessionItem = res.body.items.find((s: { id: string }) => s.id === ids.freeSession);
  assert.equal(freeSessionItem.mediaProvider, undefined);
  assert.equal(freeSessionItem.externalSessionReference, undefined);

  // Single session endpoint also redacts sensitive fields
  const detail = await request(server).get(`/api/v1/live-sessions/${ids.freeSession}`).expect(200);
  assert.equal(detail.body.mediaProvider, undefined);
  assert.equal(detail.body.externalSessionReference, undefined);

  // Draft session single endpoint returns 404
  await request(server).get(`/api/v1/live-sessions/${ids.draftSession}`).expect(404);
});

test('free live session registration succeeds and is idempotent', async () => {
  // First registration
  const res1 = await request(server)
    .post(`/api/v1/live-sessions/${ids.freeSession}/register`)
    .set('Authorization', auth(tokenA))
    .send({ reminderEnabled: true })
    .expect(201);

  assert.equal(res1.body.status, 'REGISTERED');
  assert.equal(res1.body.userId, ids.userA);
  assert.equal(res1.body.sessionId, ids.freeSession);

  // Duplicate registration by same user returns existing registration
  const res2 = await request(server)
    .post(`/api/v1/live-sessions/${ids.freeSession}/register`)
    .set('Authorization', auth(tokenA))
    .send({ reminderEnabled: true })
    .expect(201);

  assert.equal(res1.body.id, res2.body.id);
});

test('enrollment-restricted session allows enrolled student and rejects unenrolled user', async () => {
  // User B is not enrolled in course -> 403 Forbidden
  const rejectRes = await request(server)
    .post(`/api/v1/live-sessions/${ids.restrictedSession}/register`)
    .set('Authorization', auth(tokenB))
    .send({})
    .expect(403);

  assert.ok(rejectRes.body.error);

  // User A is enrolled in course -> 201 Created
  const acceptRes = await request(server)
    .post(`/api/v1/live-sessions/${ids.restrictedSession}/register`)
    .set('Authorization', auth(tokenA))
    .send({})
    .expect(201);

  assert.equal(acceptRes.body.status, 'REGISTERED');
});

test('paid live session registration rejects direct booking without payment checkout', async () => {
  const res = await request(server)
    .post(`/api/v1/live-sessions/${ids.paidSession}/register`)
    .set('Authorization', auth(tokenA))
    .send({})
    .expect(403);

  assert.ok(res.body.error);
});

test('capacity limit is enforced safely under concurrent registrations', async () => {
  // Capacity is 2
  // Create 3 extra distinct users to test capacity limit under concurrency
  const extraUsers = await Promise.all([
    owner.user.create({ data: { phone: `+1${randomInt(2000000000, 9999999999)}` } }),
    owner.user.create({ data: { phone: `+1${randomInt(2000000000, 9999999999)}` } }),
    owner.user.create({ data: { phone: `+1${randomInt(2000000000, 9999999999)}` } }),
  ]);

  const sessions = new SessionService(runtime);
  const extraTokens = await Promise.all(extraUsers.map((u) => sessions.createSession(u.id).then((s) => s.token)));

  // Try to register 3 users concurrently for capacity=2 session
  const results = await Promise.all(
    extraTokens.map((t) =>
      request(server)
        .post(`/api/v1/live-sessions/${ids.capacitySession}/register`)
        .set('Authorization', auth(t))
        .send({}),
    ),
  );

  const statuses = results.map((r) => r.status);
  const successCount = statuses.filter((s) => s === 201).length;
  const conflictCount = statuses.filter((s) => s === 409).length;

  assert.equal(successCount, 2, 'Exactly 2 registrations must be allowed for capacity=2');
  assert.equal(conflictCount, 1, 'Third registration must be rejected with 409 Conflict');

  // Cleanup extra users
  await owner.liveSessionRegistration.deleteMany({ where: { sessionId: ids.capacitySession } });
  for (const u of extraUsers) {
    await owner.user.delete({ where: { id: u.id } });
  }
});

test('cancel registration marks status cancelled and frees seat', async () => {
  await request(server)
    .post(`/api/v1/live-sessions/${ids.freeSession}/cancel-registration`)
    .set('Authorization', auth(tokenA))
    .expect(201);

  // Check detail indicates user is no longer registered
  const detail = await request(server)
    .get(`/api/v1/live-sessions/${ids.freeSession}`)
    .set('Authorization', auth(tokenA))
    .expect(200);

  assert.equal(detail.body.isRegistered, false);
});

test('My Schedule API unifies consultations and live sessions with user isolation', async () => {
  // Create a booking for User A
  const bookingDate = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const booking = await owner.booking.create({
    data: {
      userId: ids.userA,
      consultationServiceId: ids.consultation,
      startAt: bookingDate,
      endAt: new Date(bookingDate.getTime() + 45 * 60 * 1000),
      status: 'CONFIRMED',
      paymentStatus: 'NOT_REQUIRED',
      priceMinorSnapshot: 0,
      currency: 'INR',
    },
  });

  // Re-register User A for free live session
  await request(server)
    .post(`/api/v1/live-sessions/${ids.freeSession}/register`)
    .set('Authorization', auth(tokenA))
    .send({ reminderEnabled: true })
    .expect(201);

  // User A checks My Schedule
  const scheduleA = await request(server)
    .get('/api/v1/me/schedule')
    .set('Authorization', auth(tokenA))
    .expect(200);

  assert.ok(scheduleA.body.items.length >= 2);
  const types = scheduleA.body.items.map((i: { type: string }) => i.type);
  assert.ok(types.includes('CONSULTATION'));
  assert.ok(types.includes('LIVE_SESSION'));

  // User B checks My Schedule: does not see User A's items
  const scheduleB = await request(server)
    .get('/api/v1/me/schedule')
    .set('Authorization', auth(tokenB))
    .expect(200);

  const idsB = scheduleB.body.items.map((i: { id: string }) => i.id);
  assert.ok(!idsB.includes(booking.id));

  // Update reminder preference
  const remUpdate = await request(server)
    .patch(`/api/v1/me/schedule/reminders/${ids.freeSession}`)
    .set('Authorization', auth(tokenA))
    .send({ isEnabled: false })
    .expect(200);

  assert.equal(remUpdate.body.isEnabled, false);
});
