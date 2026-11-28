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
import { OtpService } from '../src/auth/services/otp.service.js';
import { configureHttp } from '../src/common/http.js';
import { DisabledPaidEnrollmentService } from '../src/courses/learning.service.js';
import { seedSamples } from '../src/database/sample-seed.js';

let owner: PrismaService, runtime: PrismaService, app: INestApplication, server: Server;
let tokenA: string, tokenB: string;
const tag = `b3-test-${randomUUID()}`;
const ids = { category: randomUUID(), inactive: randomUUID(), free: randomUUID(), paid: randomUUID(), draft: randomUUID(), hiddenCategoryCourse: randomUUID(), first: randomUUID(), second: randomUUID(), privateLesson: randomUUID(), paidLesson: randomUUID(), userA: randomUUID(), userB: randomUUID() };
const phoneA = `+1${randomInt(2000000000, 9999999999)}`, phoneB = `+1${randomInt(2000000000, 9999999999)}`;
const courseIds = [ids.free, ids.paid, ids.draft, ids.hiddenCategoryCourse];
const userIds = [ids.userA, ids.userB];
const base = (lesson = ids.first, course = ids.free) => `/api/v1/me/courses/${course}/lessons/${lesson}`;
const auth = (token: string) => `Bearer ${token}`;

before(async () => {
  const env = dotenv.parse(readFileSync('.env'));
  const migration = dotenv.parse(readFileSync('.env.migration'));
  for (const url of [env['DATABASE_URL'], migration['MIGRATION_DATABASE_URL']]) {
    assert.ok(url, 'Local integration credentials required');
    const target = new URL(url);
    assert.ok(['127.0.0.1', 'localhost'].includes(target.hostname) && /_(dev|test)$/.test(target.pathname), 'Refusing a non-local development/test target');
  }
  Object.assign(process.env, { NODE_ENV: 'test', PORT: '3000', DATABASE_URL: env['DATABASE_URL'], CORS_ALLOWED_ORIGINS: '' });
  owner = new PrismaService(new ConfigService({ DATABASE_URL: migration['MIGRATION_DATABASE_URL'] }));
  runtime = new PrismaService(new ConfigService({ DATABASE_URL: env['DATABASE_URL'] }));
  await owner.category.createMany({ data: [ { id: ids.category, slug: tag, name: 'B3 test category', description: 'Owned test fixture' }, { id: ids.inactive, slug: `${tag}-inactive`, name: 'Inactive test', description: 'Owned test fixture', isActive: false } ] });
  for (const [id, suffix, price, status, categoryId] of [ [ids.free, 'free', 0, 'PUBLISHED', ids.category], [ids.paid, 'paid', 10000, 'PUBLISHED', ids.category], [ids.draft, 'draft', 0, 'DRAFT', ids.category], [ids.hiddenCategoryCourse, 'hidden', 0, 'PUBLISHED', ids.inactive] ] as const) {
    await owner.course.create({ data: { id, categoryId, slug: `${tag}-${suffix}`, title: `${tag} ${suffix}`, shortDescription: 'Explicit sample fixture', fullDescription: 'Not an official course or price', instructorName: 'Sample instructor', priceMinor: price, durationSeconds: 120, publicationStatus: status } });
  }
  await owner.lesson.createMany({ data: [
    { id: ids.first, courseId: ids.free, title: 'First', description: 'Sample', displayOrder: 0, durationSeconds: 60, publicationStatus: 'PUBLISHED', mediaReference: 'PRIVATE_MEDIA_SENTINEL', isPreview: true },
    { id: ids.second, courseId: ids.free, title: 'Second', description: 'Sample', displayOrder: 1, durationSeconds: 60, publicationStatus: 'PUBLISHED' },
    { id: ids.privateLesson, courseId: ids.free, title: 'Draft lesson', description: 'Private', displayOrder: 2, durationSeconds: 60, publicationStatus: 'DRAFT' },
    { id: ids.paidLesson, courseId: ids.paid, title: 'Paid lesson', description: 'Sample', displayOrder: 0, durationSeconds: 60, publicationStatus: 'PUBLISHED', mediaReference: 'PRIVATE_PAID_SENTINEL' },
  ] });
  await owner.user.createMany({ data: [{ id: ids.userA, phone: phoneA }, { id: ids.userB, phone: phoneB }] });
  const sessions = new SessionService(runtime);
  tokenA = (await sessions.createSession(ids.userA)).token;
  tokenB = (await sessions.createSession(ids.userB)).token;
  const { AppModule } = await import('../src/app.module.js');
  const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(PrismaService).useValue(runtime).compile();
  app = module.createNestApplication({ logger: false });
  configureHttp(app, () => {});
  await app.listen(0, '127.0.0.1');
  server = app.getHttpServer() as Server;
});

after(async () => {
  await app?.close();
  if (owner) {
    // Delete only UUIDs created by this test run; never reset/truncate or touch existing records.
    await owner.lessonProgress.deleteMany({ where: { userId: { in: userIds } } });
    await owner.enrollment.deleteMany({ where: { userId: { in: userIds } } });
    await owner.otpChallenge.deleteMany({ where: { phone: { in: [phoneA, phoneB] } } });
    await owner.user.deleteMany({ where: { id: { in: userIds } } });
    await owner.lesson.deleteMany({ where: { courseId: { in: courseIds } } });
    await owner.course.deleteMany({ where: { id: { in: courseIds } } });
    await owner.category.deleteMany({ where: { id: { in: [ids.category, ids.inactive] } } });
    await owner.$disconnect();
  }
  await runtime?.$disconnect();
});

test('published catalogue supports bounded pagination, category, difficulty and search', async () => {
  const response = await request(server).get('/api/v1/courses').query({ search: tag, categoryId: ids.category, difficultyLevel: 'BEGINNER', pageSize: 1 }).expect(200);
  assert.equal(response.body.total, 2);
  assert.equal(response.body.items.length, 1);
  const next = await request(server).get('/api/v1/courses').query({ search: tag, pageSize: 1, page: 2 }).expect(200);
  assert.notEqual(next.body.items[0].id, response.body.items[0].id);
  await request(server).get('/api/v1/courses?pageSize=51').expect(400);
  await request(server).get('/api/v1/courses?page=0').expect(400);
  await request(server).get('/api/v1/courses?publicationStatus=DRAFT').expect(400);
  const none = await request(server).get('/api/v1/courses').query({ search: tag, difficultyLevel: 'ADVANCED' }).expect(200);
  assert.equal(none.body.total, 0);
  const categories = await request(server).get('/api/v1/categories?pageSize=50').expect(200);
  assert.ok(categories.body.items.some((c: { id: string }) => c.id === ids.category));
  assert.ok(!categories.body.items.some((c: { id: string }) => c.id === ids.inactive));
});
test('details and lessons hide unpublished records and all media references', async () => {
  await request(server).get(`/api/v1/courses/${ids.draft}`).expect(404);
  await request(server).get(`/api/v1/courses/${ids.hiddenCategoryCourse}`).expect(404);
  await request(server).get(`/api/v1/courses/${ids.draft}/lessons`).expect(404);
  const detail = await request(server).get(`/api/v1/courses/${ids.free}`).expect(200);
  assert.equal(detail.body.id, ids.free);
  const lessons = await request(server).get(`/api/v1/courses/${ids.free}/lessons`).expect(200);
  assert.equal(lessons.body.total, 2);
  assert.deepEqual(lessons.body.items.map((l: { id: string }) => l.id), [ids.first, ids.second]);
  assert.doesNotMatch(JSON.stringify(lessons.body), /mediaReference|PRIVATE_MEDIA_SENTINEL|Draft lesson/);
});
test('enrollment requires authentication and cannot trust caller identity or price', async () => {
  await request(server).post(`/api/v1/courses/${ids.free}/enrollments`).send({}).expect(401);
  await request(server).post(`/api/v1/courses/${ids.free}/enrollments`).set('Authorization', auth(tokenA)).send({ userId: ids.userB, priceMinor: 0 }).expect(400);
  await request(server).post(`/api/v1/courses/${ids.paid}/enrollments`).set('Authorization', auth(tokenA)).send({}).expect(403);
  assert.equal(await runtime.enrollment.count({ where: { userId: ids.userA, courseId: ids.paid } }), 0);
  await assert.rejects(new DisabledPaidEnrollmentService().grantVerifiedPurchase('untrusted-client-reference'));
});
test('concurrent free enrollment is idempotent with one account-course record', async () => {
  const results = await Promise.all(Array.from({ length: 6 }, () => request(server).post(`/api/v1/courses/${ids.free}/enrollments`).set('Authorization', auth(tokenA)).send({}).expect(201)));
  assert.equal(new Set(results.map(r => r.body.id)).size, 1);
  assert.equal(await runtime.enrollment.count({ where: { userId: ids.userA, courseId: ids.free } }), 1);
  await request(server).get(`/api/v1/me/courses/${ids.free}/enrollment`).set('Authorization', auth(tokenA)).expect(200);
});
test('My Learning is account-specific; no progress is created by opening a lesson', async () => {
  const mine = await request(server).get('/api/v1/me/courses').set('Authorization', auth(tokenA)).expect(200);
  assert.equal(mine.body.items.length, 1);
  assert.equal(mine.body.items[0].progress.completedLessons, 0);
  const other = await request(server).get('/api/v1/me/courses').set('Authorization', auth(tokenB)).expect(200);
  assert.equal(other.body.total, 0);
  await request(server).get(`${base()}/progress`).set('Authorization', auth(tokenB)).expect(403);
  await request(server).get('/api/v1/me/courses').query({ userId: ids.userA }).set('Authorization', auth(tokenB)).expect(400);
  await request(server).get(`${base()}/progress`).set('Authorization', auth(tokenA)).expect(200);
  assert.equal(await runtime.lessonProgress.count({ where: { userId: ids.userA } }), 0);
});
test('save and restore position validates duration, course ownership and unknown fields', async () => {
  for (const positionSeconds of [-1, 61, 1.5]) await request(server).put(`${base()}/progress`).set('Authorization', auth(tokenA)).send({ positionSeconds, expectedVersion: 0 }).expect(400);
  await request(server).put(`${base(ids.paidLesson)}/progress`).set('Authorization', auth(tokenA)).send({ positionSeconds: 10, expectedVersion: 0 }).expect(404);
  await request(server).put(`${base(ids.privateLesson)}/progress`).set('Authorization', auth(tokenA)).send({ positionSeconds: 10, expectedVersion: 0 }).expect(404);
  await request(server).put(`${base()}/progress`).set('Authorization', auth(tokenA)).send({ positionSeconds: 10, expectedVersion: 0, userId: ids.userB }).expect(400);
  const saved = await request(server).put(`${base()}/progress`).set('Authorization', auth(tokenA)).send({ positionSeconds: 10, expectedVersion: 0 }).expect(200);
  assert.equal(saved.body.version, 1);
  const restored = await request(server).get(`${base()}/progress`).set('Authorization', auth(tokenA)).expect(200);
  assert.equal(restored.body.lastPositionSeconds, 10);
  const retry = await request(server).put(`${base()}/progress`).set('Authorization', auth(tokenA)).send({ positionSeconds: 10, expectedVersion: 0 }).expect(200);
  assert.equal(retry.body.version, 1);
});
test('concurrent differing writes produce a conflict without lost updates', async () => {
  const responses = await Promise.all([20, 30].map(positionSeconds => request(server).put(`${base()}/progress`).set('Authorization', auth(tokenA)).send({ positionSeconds, expectedVersion: 1 })));
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  const state = await runtime.lessonProgress.findUniqueOrThrow({ where: { userId_lessonId: { userId: ids.userA, lessonId: ids.first } } });
  assert.equal(state.version, 2);
  assert.ok([20, 30].includes(state.lastPositionSeconds));
  assert.equal(await runtime.lessonProgress.count({ where: { userId: ids.userA, lessonId: ids.first } }), 1);
});
test('completion is explicit, retry-safe, and server summary uses published lessons', async () => {
  await request(server).put(`${base()}/progress`).set('Authorization', auth(tokenA)).send({ positionSeconds: 60, expectedVersion: 2 }).expect(200);
  let summary = await request(server).get(`/api/v1/me/courses/${ids.free}/progress`).set('Authorization', auth(tokenA)).expect(200);
  assert.equal(summary.body.completedLessons, 0);
  const complete = await request(server).put(`${base()}/completion`).set('Authorization', auth(tokenA)).send({ expectedVersion: 3 }).expect(200);
  const retry = await request(server).put(`${base()}/completion`).set('Authorization', auth(tokenA)).send({ expectedVersion: 3 }).expect(200);
  assert.equal(complete.body.completedAt, retry.body.completedAt);
  summary = await request(server).get(`/api/v1/me/courses/${ids.free}/progress`).set('Authorization', auth(tokenA)).expect(200);
  assert.equal(summary.body.totalLessons, 2);
  assert.equal(summary.body.completionPercentage, 50);
  assert.equal(summary.body.resume.lessonId, ids.second);
  assert.equal(summary.body.clientReported, true);
});
test('media access authenticates and authorizes before reporting unconfigured delivery', async () => {
  const media = `/api/v1/courses/${ids.free}/lessons/${ids.first}/media-access`;
  await request(server).get(media).expect(401);
  await request(server).get(media).set('Authorization', auth(tokenB)).expect(403);
  const response = await request(server).get(media).set('Authorization', auth(tokenA)).expect(503);
  assert.doesNotMatch(JSON.stringify(response.body), /PRIVATE_MEDIA|mediaReference|credential/);
});
test('two enrolled accounts retain independent playback and completion', async () => {
  await request(server).post(`/api/v1/courses/${ids.free}/enrollments`).set('Authorization', auth(tokenB)).send({}).expect(201);
  const before = await request(server).get(`${base()}/progress`).set('Authorization', auth(tokenB)).expect(200);
  assert.equal(before.body.version, 0);
  await request(server).put(`${base()}/progress`).set('Authorization', auth(tokenB)).send({ positionSeconds: 3, expectedVersion: 0 }).expect(200);
  const a = await request(server).get(`${base()}/progress`).set('Authorization', auth(tokenA)).expect(200);
  const b = await request(server).get(`${base()}/progress`).set('Authorization', auth(tokenB)).expect(200);
  assert.equal(a.body.lastPositionSeconds, 60);
  assert.equal(a.body.completionStatus, 'COMPLETED');
  assert.equal(b.body.lastPositionSeconds, 3);
  assert.equal(b.body.completionStatus, 'IN_PROGRESS');
});
test('revoked enrollment and suspended/revoked sessions cannot access learning', async () => {
  await owner.enrollment.update({ where: { userId_courseId: { userId: ids.userA, courseId: ids.free } }, data: { enrollmentStatus: 'REVOKED' } });
  await request(server).get(`${base()}/progress`).set('Authorization', auth(tokenA)).expect(403);
  await request(server).post(`/api/v1/courses/${ids.free}/enrollments`).set('Authorization', auth(tokenA)).send({}).expect(403);
  await owner.enrollment.update({ where: { userId_courseId: { userId: ids.userA, courseId: ids.free } }, data: { enrollmentStatus: 'ACTIVE' } });
  await owner.user.update({ where: { id: ids.userB }, data: { status: 'SUSPENDED' } });
  await request(server).get('/api/v1/me/courses').set('Authorization', auth(tokenB)).expect(401);
  await owner.user.update({ where: { id: ids.userB }, data: { status: 'ACTIVE' } });
  await new SessionService(runtime).revokeSessionByToken(tokenB);
  await request(server).get('/api/v1/me/courses').set('Authorization', auth(tokenB)).expect(401);
});
test('existing trusted paid entitlement can be read without a new grant', async () => {
  const fixture = await owner.enrollment.create({ data: { userId: ids.userA, courseId: ids.paid, accessSource: 'ADMIN_GRANT' } });
  const response = await request(server).post(`/api/v1/courses/${ids.paid}/enrollments`).set('Authorization', auth(tokenA)).send({}).expect(201);
  assert.equal(response.body.id, fixture.id);
  assert.equal(response.body.accessSource, 'ADMIN_GRANT');
  assert.equal(await runtime.enrollment.count({ where: { userId: ids.userA, courseId: ids.paid } }), 1);
});
test('database uniqueness, foreign keys, nonnegative checks and runtime catalogue grants hold', async () => {
  await assert.rejects(runtime.enrollment.create({ data: { userId: ids.userA, courseId: ids.free, accessSource: 'FREE' } }));
  await assert.rejects(runtime.lessonProgress.create({ data: { userId: ids.userA, lessonId: ids.first } }));
  await assert.rejects(runtime.lessonProgress.create({ data: { userId: ids.userB, lessonId: ids.second, lastPositionSeconds: -1 } }));
  await assert.rejects(runtime.enrollment.create({ data: { userId: ids.userA, courseId: randomUUID(), accessSource: 'FREE' } }));
  await assert.rejects(owner.course.update({ where: { id: ids.free }, data: { priceMinor: -1 } }));
  await assert.rejects(owner.lesson.update({ where: { id: ids.first }, data: { durationSeconds: -1 } }));
  await assert.rejects(runtime.course.delete({ where: { id: ids.free } }));
  await assert.rejects(runtime.adminAuditLog.updateMany({ data: { actionType: 'TAMPERED' } }));
  await assert.rejects(runtime.adminAuditLog.deleteMany({}));
});
test('B2 OTP concurrency consumes only once and caps concurrent incorrect attempts', async () => {
  const otp = new OtpService(runtime, new ConfigService({ NODE_ENV: 'test' }));
  const challenge = await otp.createChallenge(phoneA);
  const verifies = await Promise.allSettled(Array.from({ length: 5 }, () => otp.verifyChallenge(challenge.challengeId, challenge.devOtp!)));
  assert.equal(verifies.filter(v => v.status === 'fulfilled').length, 1);
  const wrong = await otp.createChallenge(phoneB);
  const attempts = await Promise.allSettled(Array.from({ length: 10 }, () => otp.verifyChallenge(wrong.challengeId, '000000')));
  assert.ok(attempts.every(a => a.status === 'rejected'));
  assert.equal((await runtime.otpChallenge.findUniqueOrThrow({ where: { id: wrong.challengeId } })).attempts, 5);
  await assert.rejects(otp.verifyChallenge(wrong.challengeId, wrong.devOtp!));
});
test('B2 resend is serialized and invalidates the previous challenge', async () => {
  const otp = new OtpService(runtime, new ConfigService({ NODE_ENV: 'test' }));
  const old = await otp.createChallenge(phoneA);
  await owner.otpChallenge.update({ where: { id: old.challengeId }, data: { resendAt: new Date(0) } });
  const resends = await Promise.allSettled([otp.createChallenge(phoneA), otp.createChallenge(phoneA)]);
  assert.equal(resends.filter(r => r.status === 'fulfilled').length, 1);
  await assert.rejects(otp.verifyChallenge(old.challengeId, old.devOtp!));
});
test('sample seed is repeatable and preserves records; test transaction rolls back', async () => {
  const rollback = new Error('Intentional test rollback');
  await assert.rejects(owner.$transaction(async tx => {
    await seedSamples(tx);
    const before = await tx.course.findUniqueOrThrow({ where: { slug: 'sample-inner-calm' }, include: { lessons: true } });
    await seedSamples(tx);
    const after = await tx.course.findUniqueOrThrow({ where: { slug: 'sample-inner-calm' }, include: { lessons: true } });
    assert.deepEqual(after, before);
    throw rollback;
  }), error => error === rollback);
});
test('real health endpoint still reports PostgreSQL up', async () => {
  const result = await request(server).get('/api/v1/health').expect(200);
  assert.equal(result.body.database, 'up');
});

test('Smart OTP persists provider tracking and serializes concurrent send and verify', async t => {
  const phone = '+919' + randomInt(100000000, 999999999);
  const base = 'https://sms-otp.myprofunnels.co.in/dev/otp/';
  let sends = 0, verifies = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === base + 'send') sends++;
    else if (url === base + 'verify') verifies++;
    else throw new Error('Unexpected provider route');
    return Response.json({ return: true, status_code: 200, request_id: 'mock-tracking-id' });
  });
  const service = new OtpService(runtime, new ConfigService({
    NODE_ENV: 'development', SMS_PROVIDER: 'myprofunnels', MYPROFUNNELS_SMS_API_KEY: 'fixture',
    MYPROFUNNELS_OTP_API_URL: base + 'send', MYPROFUNNELS_OTP_VERIFY_URL: base + 'verify',
    MYPROFUNNELS_OTP_LENGTH: '6', MYPROFUNNELS_OTP_EXPIRY: '5', MYPROFUNNELS_OTP_ID: 'fixture',
  }));
  const challenge = await service.createChallenge(phone);
  try {
    assert.equal(challenge.devOtp, undefined);
    assert.equal(Date.parse(challenge.expiresAt) - Date.parse(challenge.resendAt), 240000);
    await assert.rejects(service.createChallenge(phone));
    assert.equal(sends, 1);
    const row = await runtime.otpChallenge.findUniqueOrThrow({ where: { id: challenge.challengeId } });
    assert.deepEqual(row.metadata, { providerRequestId: 'mock-tracking-id' });
    const results = await Promise.allSettled([1, 2].map(() => service.verifyChallenge(challenge.challengeId, '012345')));
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal(verifies, 1);
    await assert.rejects(service.verifyChallenge(challenge.challengeId, '012345'));
  } finally {
    await owner.otpChallenge.delete({ where: { id: challenge.challengeId } });
  }
});
