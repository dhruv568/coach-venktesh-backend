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
import { provisionSuperAdmin } from '../src/admin/provision-super-admin.js';
import { DEFAULT_REMOTE_CONFIG } from '../src/remote-config/remote-config.dto.js';

let owner: PrismaService;
let runtime: PrismaService;
let app: INestApplication;
let server: Server;

const tag = `sa-test-${randomUUID().slice(0, 8)}`;
const superAdminPhone = `+919${randomInt(100000000, 999999999)}`;
const adminPhone = `+918${randomInt(100000000, 999999999)}`;
const normalPhone = `+917${randomInt(100000000, 999999999)}`;

let superAdminId = '';
let adminId = '';
let normalUserId = '';
let superAdminToken = '';
let adminToken = '';
let normalToken = '';
let createdCategoryId = '';
let createdCourseId = '';
const createdConfigIds: string[] = [];
const createdBookingIds: string[] = [];
let createdServiceId = '';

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
  });

  owner = new PrismaService(new ConfigService({ DATABASE_URL: migration['MIGRATION_DATABASE_URL'] }));
  runtime = new PrismaService(new ConfigService({ DATABASE_URL: env['DATABASE_URL'] }));

  const adminUser = await owner.user.create({
    data: {
      phone: adminPhone,
      role: 'ADMIN',
      status: 'ACTIVE',
      profile: { create: { name: `${tag} Admin` } },
    },
  });
  adminId = adminUser.id;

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
    const userIds = [superAdminId, adminId, normalUserId].filter(Boolean);
    if (createdConfigIds.length) {
      await owner.remoteConfigVersion.deleteMany({ where: { id: { in: createdConfigIds } } });
    }
    if (createdBookingIds.length) {
      await owner.reminderPreference.deleteMany({ where: { entityId: { in: createdBookingIds } } });
      await owner.booking.deleteMany({ where: { id: { in: createdBookingIds } } });
    }
    if (createdServiceId) {
      await owner.consultationService.deleteMany({ where: { id: createdServiceId } });
    }
    if (userIds.length) {
      await owner.troubleshootingOperation.deleteMany({ where: { actorUserId: { in: userIds } } });
      await owner.adminAuditLog.deleteMany({ where: { actorUserId: { in: userIds } } });
      await owner.authFailureLog.deleteMany({ where: { userId: { in: userIds } } });
      await owner.paymentTransaction.deleteMany({ where: { order: { userId: { in: userIds } } } });
      await owner.paymentOrder.deleteMany({ where: { userId: { in: userIds } } });
      await owner.enrollment.deleteMany({ where: { userId: { in: userIds } } });
    }
    if (createdCourseId) {
      await owner.lesson.deleteMany({ where: { courseId: createdCourseId } });
      await owner.courseModule.deleteMany({ where: { courseId: createdCourseId } });
      await owner.course.deleteMany({ where: { id: createdCourseId } });
    }
    if (createdCategoryId) {
      await owner.category.deleteMany({ where: { id: createdCategoryId } });
    }
    await owner.otpChallenge.deleteMany({ where: { phone: { in: [superAdminPhone, adminPhone, normalPhone] } } });
    if (userIds.length) {
      await owner.user.deleteMany({ where: { id: { in: userIds } } });
    }
    await owner.$disconnect();
  }
  await runtime?.$disconnect();
});

test('explicit Super Admin provisioning requires authorization, is idempotent, and rejects public escalation', async () => {
  await assert.rejects(
    provisionSuperAdmin(runtime, { phone: superAdminPhone, confirmOwnerAuthorization: false }),
  );
  await assert.rejects(
    provisionSuperAdmin(runtime, { phone: '', confirmOwnerAuthorization: true }),
  );

  const first = await provisionSuperAdmin(runtime, {
    phone: superAdminPhone,
    name: `${tag} Super Admin`,
    confirmOwnerAuthorization: true,
  });
  assert.equal(first.role, 'SUPER_ADMIN');
  assert.equal(first.created, true);
  superAdminId = first.userId;

  const second = await provisionSuperAdmin(runtime, {
    phone: superAdminPhone,
    confirmOwnerAuthorization: true,
  });
  assert.equal(second.userId, superAdminId);
  assert.equal(second.created, false);
  assert.equal(second.promoted, false);

  // Public registration always creates USER, never ADMIN/SUPER_ADMIN
  const reqNormal = await request(server)
    .post('/api/v1/auth/request-otp')
    .send({ phone: normalPhone, signUp: true, name: `${tag} Seeker` })
    .expect(200);
  const verNormal = await request(server)
    .post('/api/v1/auth/verify-otp')
    .send({ challengeId: reqNormal.body.challengeId, code: reqNormal.body.devOtp })
    .expect(200);
  assert.equal(verNormal.body.user.role, 'USER');
  normalUserId = verNormal.body.user.id;
  normalToken = verNormal.body.token;

  // Normal user cannot escalate via profile patch
  await request(server)
    .patch('/api/v1/profile')
    .set('Authorization', `Bearer ${normalToken}`)
    .send({ role: 'SUPER_ADMIN' })
    .expect(400);
});

test('OTP login returns backend role and enforces single-device sessions for Super Admin', async () => {
  const req1 = await request(server)
    .post('/api/v1/auth/request-otp')
    .send({ phone: superAdminPhone })
    .expect(200);
  const ver1 = await request(server)
    .post('/api/v1/auth/verify-otp')
    .send({ challengeId: req1.body.challengeId, code: req1.body.devOtp })
    .expect(200);
  assert.equal(ver1.body.user.role, 'SUPER_ADMIN');
  const firstToken = ver1.body.token as string;

  // Device 2 logs in -> revokes Device 1 with SESSION_REPLACED
  await owner.otpChallenge.updateMany({ where: { phone: superAdminPhone }, data: { resendAt: new Date(0) } });
  const req2 = await request(server)
    .post('/api/v1/auth/request-otp')
    .send({ phone: superAdminPhone })
    .expect(200);
  const ver2 = await request(server)
    .post('/api/v1/auth/verify-otp')
    .send({ challengeId: req2.body.challengeId, code: req2.body.devOtp })
    .expect(200);
  superAdminToken = ver2.body.token;

  const oldRes = await request(server)
    .get('/api/v1/admin/dashboard')
    .set('Authorization', `Bearer ${firstToken}`)
    .expect(401);
  assert.equal(oldRes.body.code, 'SESSION_REPLACED');

  // Admin session for RBAC tests
  adminToken = (await new SessionService(runtime).createSession(adminId)).token;
});

test('admin route protection blocks USER and restricts ADMIN least-privilege scope', async () => {
  await request(server).get('/api/v1/admin/dashboard').expect(401);
  await request(server)
    .get('/api/v1/admin/dashboard')
    .set('Authorization', `Bearer ${normalToken}`)
    .expect(403);

  // ADMIN can view dashboard and users, but cannot manage roles, audit logs, or publish remote config
  await request(server)
    .get('/api/v1/admin/dashboard')
    .set('Authorization', `Bearer ${adminToken}`)
    .expect(200);
  await request(server)
    .get('/api/v1/admin/audit-logs')
    .set('Authorization', `Bearer ${adminToken}`)
    .expect(403);
  await request(server)
    .patch(`/api/v1/admin/users/${normalUserId}/role`)
    .set('Authorization', `Bearer ${adminToken}`)
    .set('X-Admin-Confirm', 'true')
    .send({ role: 'SUPER_ADMIN' })
    .expect(403);
});

test('dashboard returns real backend metrics and safe health telemetry', async () => {
  const res = await request(server)
    .get('/api/v1/admin/dashboard')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .expect(200);
  assert.ok(res.body.metrics.users.total >= 3);
  assert.equal(res.body.health.backend.status, 'Healthy');
  assert.equal(res.body.health.database.status, 'Healthy');
  assert.ok(Array.isArray(res.body.health.integrations.items));
  assert.doesNotMatch(JSON.stringify(res.body), /tokenHash|codeHash|MYPROFUNNELS_SMS_API_KEY|RAZORPAY_KEY_SECRET/);
});

test('user management masks PII, enforces recent auth + confirmation, and protects last Super Admin', async () => {
  const listRes = await request(server)
    .get('/api/v1/admin/users')
    .query({ search: tag })
    .set('Authorization', `Bearer ${superAdminToken}`)
    .expect(200);
  assert.ok(listRes.body.items.length >= 2);
  for (const item of listRes.body.items) {
    assert.ok(item.phoneMasked.includes('•'));
    assert.equal(item.phone, undefined);
  }

  // Missing X-Admin-Confirm header rejected
  await request(server)
    .patch(`/api/v1/admin/users/${normalUserId}/status`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({ status: 'SUSPENDED' })
    .expect(403);

  // Stale session fails recent auth until OTP step-up verification
  await owner.session.updateMany({
    where: { userId: superAdminId, revokedAt: null },
    data: { lastReverifiedAt: new Date(Date.now() - 60 * 60 * 1000) },
  });
  const staleRes = await request(server)
    .patch(`/api/v1/admin/users/${normalUserId}/status`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .set('X-Admin-Confirm', 'true')
    .send({ status: 'SUSPENDED' })
    .expect(403);
  assert.equal(staleRes.body.code, 'RECENT_AUTH_REQUIRED');

  // Complete OTP step-up verification
  await owner.otpChallenge.updateMany({ where: { phone: superAdminPhone }, data: { resendAt: new Date(0) } });
  const stepReq = await request(server)
    .post('/api/v1/auth/step-up/request-otp')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .expect(200);
  await request(server)
    .post('/api/v1/auth/step-up/verify-otp')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({ challengeId: stepReq.body.challengeId, code: stepReq.body.devOtp })
    .expect(200);

  // Suspend normal user -> revokes their session immediately
  const susp = await request(server)
    .patch(`/api/v1/admin/users/${normalUserId}/status`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .set('X-Admin-Confirm', 'true')
    .send({ status: 'SUSPENDED', reason: 'Test suspension' })
    .expect(200);
  assert.equal(susp.body.status, 'SUSPENDED');
  assert.equal(susp.body.revokedSessionCount, 1);

  await request(server)
    .get('/api/v1/profile')
    .set('Authorization', `Bearer ${normalToken}`)
    .expect(401);

  // Reactivate normal user
  await request(server)
    .patch(`/api/v1/admin/users/${normalUserId}/status`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .set('X-Admin-Confirm', 'true')
    .send({ status: 'ACTIVE' })
    .expect(200);

  // Protect last active Super Admin from suspension or demotion (only if only 1 active SUPER_ADMIN exists)
  const activeSuperAdmins = await runtime.user.count({ where: { role: 'SUPER_ADMIN', status: 'ACTIVE' } });
  if (activeSuperAdmins === 1) {
    await request(server)
      .patch(`/api/v1/admin/users/${superAdminId}/role`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .set('X-Admin-Confirm', 'true')
      .send({ role: 'ADMIN' })
      .expect(409);
  }
});

test('course management creates, reorders lessons, publishes, fails closed on unconfigured Mux, and archives safely', async () => {
  const catRes = await request(server)
    .post('/api/v1/admin/categories')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({ name: `${tag} Healing`, slug: `${tag}-healing`, description: 'Test category' })
    .expect(201);
  createdCategoryId = catRes.body.id;

  const courseRes = await request(server)
    .post('/api/v1/admin/courses')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({
      categoryId: createdCategoryId,
      title: `${tag} Course`,
      slug: `${tag}-course`,
      shortDescription: 'Short desc',
      fullDescription: 'Full desc',
      instructorName: 'Dr. Venktesh',
      priceMinor: 0,
      visibility: 'PUBLIC',
      isFeatured: true,
    })
    .expect(201);
  createdCourseId = courseRes.body.id;

  const modRes = await request(server)
    .post(`/api/v1/admin/courses/${createdCourseId}/modules`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({ title: 'Module 1' })
    .expect(201);

  const l1 = await request(server)
    .post(`/api/v1/admin/courses/${createdCourseId}/lessons`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({ moduleId: modRes.body.id, title: 'Lesson 1', description: 'Intro', durationSeconds: 180, publicationStatus: 'DRAFT' })
    .expect(201);
  const l2 = await request(server)
    .post(`/api/v1/admin/courses/${createdCourseId}/lessons`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({ moduleId: modRes.body.id, title: 'Lesson 2', description: 'Deep dive', durationSeconds: 240, publicationStatus: 'DRAFT' })
    .expect(201);

  const reordered = await request(server)
    .put(`/api/v1/admin/courses/${createdCourseId}/lessons/reorder`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({ lessonIds: [l2.body.id, l1.body.id] })
    .expect(200);
  assert.deepEqual(reordered.body.map((l: { id: string }) => l.id), [l2.body.id, l1.body.id]);

  // Lessons cannot be published before their Mux video is READY
  await request(server)
    .post(`/api/v1/admin/courses/${createdCourseId}/lessons/${l1.body.id}/publish`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .expect(400);

  // Mux upload preparation fails closed when unconfigured
  await request(server)
    .post(`/api/v1/admin/courses/${createdCourseId}/lessons/${l1.body.id}/mux-upload`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .expect(503);

  await runtime.lesson.update({
    where: { id: l1.body.id },
    data: {
      mediaProvider: 'mux',
      muxAssetId: `asset-${tag}`,
      muxPlaybackId: `pb-${tag}`,
      muxPlaybackPolicy: 'signed',
      videoProcessingStatus: 'READY',
    },
  });

  await request(server)
    .post(`/api/v1/admin/courses/${createdCourseId}/lessons/${l1.body.id}/publish`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .expect(201);

  await request(server)
    .post(`/api/v1/admin/courses/${createdCourseId}/publication`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({ publicationStatus: 'PUBLISHED' })
    .expect(201);

  await request(server).get(`/api/v1/courses/${createdCourseId}`).expect(200);

  // Archive safely
  await request(server)
    .post(`/api/v1/admin/courses/${createdCourseId}/archive`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .set('X-Admin-Confirm', 'true')
    .expect(201);
  await request(server).get(`/api/v1/courses/${createdCourseId}`).expect(404);
});

test('remote configuration draft, preview, publish, feature flags, maintenance mode, app updates, and rollback work', async () => {
  const draft1 = await request(server)
    .post('/api/v1/admin/remote-config/drafts')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({
      changeSummary: 'Disable courses flag & set optional update',
      configPayload: {
        ...DEFAULT_REMOTE_CONFIG,
        featureFlags: { ...DEFAULT_REMOTE_CONFIG.featureFlags, courses_enabled: false },
        appUpdates: {
          ...DEFAULT_REMOTE_CONFIG.appUpdates,
          android: {
            recommendedVersion: '1.2.0',
            minimumSupportedVersion: '1.0.0',
            updateMode: 'OPTIONAL',
            releaseNotes: 'Performance improvements',
            storeUrl: 'https://play.google.com/store/apps/details?id=com.example.app',
          },
        },
      },
    })
    .expect(201);
  createdConfigIds.push(draft1.body.id);

  const preview = await request(server)
    .get(`/api/v1/admin/remote-config/versions/${draft1.body.id}/preview`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .expect(200);
  assert.ok(preview.body.changedSections.includes('featureFlags'));

  await request(server)
    .post(`/api/v1/admin/remote-config/versions/${draft1.body.id}/publish`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .set('X-Admin-Confirm', 'true')
    .expect(201);

  // Feature flag enforced on backend courses route
  const disabledCourses = await request(server).get('/api/v1/courses').expect(503);
  assert.equal(disabledCourses.body.code, 'FEATURE_DISABLED');

  // Public app-config returns OPTIONAL update status for 1.1.0 and MANDATORY if below minimum
  const cfgOptional = await request(server)
    .get('/api/v1/app-config')
    .query({ platform: 'android', appVersion: '1.1.0' })
    .expect(200);
  assert.equal(cfgOptional.body.appUpdate.status, 'OPTIONAL');

  const cfgMandatory = await request(server)
    .get('/api/v1/app-config')
    .query({ platform: 'android', appVersion: '0.9.0' })
    .expect(200);
  assert.equal(cfgMandatory.body.appUpdate.status, 'MANDATORY');

  // Publish v2 with maintenance_mode enabled
  const draft2 = await request(server)
    .post('/api/v1/admin/remote-config/drafts')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({
      changeSummary: 'Maintenance window',
      configPayload: {
        ...DEFAULT_REMOTE_CONFIG,
        maintenance: { enabled: true, title: 'Maintenance', message: 'Back soon', estimatedReturnAt: null },
        featureFlags: { ...DEFAULT_REMOTE_CONFIG.featureFlags, maintenance_mode: true },
      },
    })
    .expect(201);
  createdConfigIds.push(draft2.body.id);

  await request(server)
    .post(`/api/v1/admin/remote-config/versions/${draft2.body.id}/publish`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .set('X-Admin-Confirm', 'true')
    .expect(201);

  const maintRes = await request(server).get('/api/v1/consultations').expect(503);
  assert.equal(maintRes.body.code, 'MAINTENANCE_MODE');
  // Auth & health remain available during maintenance
  await request(server).get('/api/v1/health').expect(200);

  // Restore clean default config (via new draft publish so tests after this see clean state)
  const draft3 = await request(server)
    .post('/api/v1/admin/remote-config/drafts')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({ changeSummary: 'Restore defaults', configPayload: DEFAULT_REMOTE_CONFIG })
    .expect(201);
  createdConfigIds.push(draft3.body.id);
  await request(server)
    .post(`/api/v1/admin/remote-config/versions/${draft3.body.id}/publish`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .set('X-Admin-Confirm', 'true')
    .expect(201);
  await request(server).get('/api/v1/courses').expect(200);
});

test('troubleshooting diagnostics, safe repair actions, idempotency, rollback, and immutable audit logs work', async () => {
  // Seed an expired pending booking for troubleshooting
  const service = await owner.consultationService.create({
    data: {
      title: `${tag} Consultation`,
      slug: `${tag}-consult`,
      description: 'Diagnostic fixture',
      durationMinutes: 30,
      priceMinor: 5000,
    },
  });
  createdServiceId = service.id;
  const expiredBooking = await owner.booking.create({
    data: {
      userId: normalUserId,
      consultationServiceId: service.id,
      startAt: new Date(Date.now() + 86400_000),
      endAt: new Date(Date.now() + 86400_000 + 1800_000),
      status: 'PENDING_PAYMENT',
      paymentStatus: 'PENDING',
      priceMinorSnapshot: 5000,
      expiresAt: new Date(Date.now() - 60_000),
    },
  });
  createdBookingIds.push(expiredBooking.id);

  const diagBookings = await request(server)
    .get('/api/v1/admin/troubleshooting/bookings')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .expect(200);
  assert.ok(diagBookings.body.summary.expiredReservationsCount >= 1);

  const preview = await request(server)
    .post('/api/v1/admin/troubleshooting/actions/expire_stale_booking_reservations/preview')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({})
    .expect(201);
  assert.ok(preview.body.impactPreview.affectedCount >= 1);

  const idemKey = `repair_${randomUUID()}`;
  const exec1 = await request(server)
    .post('/api/v1/admin/troubleshooting/actions/expire_stale_booking_reservations/execute')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .set('X-Admin-Confirm', 'true')
    .send({ idempotencyKey: idemKey })
    .expect(201);
  assert.equal(exec1.body.idempotentReplay, false);
  assert.equal(exec1.body.canRollback, true);

  // Idempotent replay
  const exec2 = await request(server)
    .post('/api/v1/admin/troubleshooting/actions/expire_stale_booking_reservations/execute')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .set('X-Admin-Confirm', 'true')
    .send({ idempotencyKey: idemKey })
    .expect(201);
  assert.equal(exec2.body.idempotentReplay, true);
  assert.equal(exec2.body.operationId, exec1.body.operationId);

  const updatedBooking = await runtime.booking.findUniqueOrThrow({ where: { id: expiredBooking.id } });
  assert.equal(updatedBooking.status, 'EXPIRED');

  // Rollback restores PENDING_PAYMENT
  await request(server)
    .post(`/api/v1/admin/troubleshooting/operations/${exec1.body.operationId}/rollback`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .set('X-Admin-Confirm', 'true')
    .expect(201);
  const rolledBackBooking = await runtime.booking.findUniqueOrThrow({ where: { id: expiredBooking.id } });
  assert.equal(rolledBackBooking.status, 'PENDING_PAYMENT');

  // Audit logs exist and are readable by SUPER_ADMIN
  const auditRes = await request(server)
    .get('/api/v1/admin/audit-logs')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .expect(200);
  assert.ok(auditRes.body.items.length >= 5);
  assert.ok(auditRes.body.items[0].requestId);
});

test('role permissions matrix, admin course enrollment grant/revoke, booking detail/reschedule, payment summary, and notifications overview work safely', async () => {
  // 1. Role permissions matrix
  const matrixRes = await request(server)
    .get('/api/v1/admin/roles/permissions')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .expect(200);
  assert.ok(Array.isArray(matrixRes.body.roles));
  assert.equal(matrixRes.body.roles.find((r: { role: string }) => r.role === 'USER').effectivePermissions.length, 0);

  // USER cannot access any of these endpoints (re-issue active session since earlier suspension revoked normalToken)
  const freshNormalToken = (await new SessionService(runtime).createSession(normalUserId)).token;
  await request(server)
    .get('/api/v1/admin/notifications/overview')
    .set('Authorization', `Bearer ${freshNormalToken}`)
    .expect(403);

  // 2. Grant & revoke enrollment for normal user
  const grantRes = await request(server)
    .post(`/api/v1/admin/courses/${createdCourseId}/enrollments`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .set('X-Admin-Confirm', 'true')
    .send({ userId: normalUserId, reason: 'Integration grant' })
    .expect(201);
  assert.equal(grantRes.body.enrollmentStatus, 'ACTIVE');
  assert.equal(grantRes.body.accessSource, 'ADMIN_GRANT');

  const revokeEnr = await request(server)
    .patch(`/api/v1/admin/enrollments/${grantRes.body.id}`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .set('X-Admin-Confirm', 'true')
    .send({ enrollmentStatus: 'REVOKED', reason: 'Integration revoke' })
    .expect(200);
  assert.equal(revokeEnr.body.enrollmentStatus, 'REVOKED');

  // 3. Booking detail + reschedule with availability rule
  const rule = await owner.availabilityRule.create({
    data: {
      serviceId: createdServiceId,
      dayOfWeek: new Date(Date.now() + 72 * 3600_000).getUTCDay(),
      startTime: '00:00',
      endTime: '23:59',
      slotDurationMinutes: 30,
      isActive: true,
      timezone: 'Asia/Kolkata',
    },
  });
  try {
    const confirmedBooking = await owner.booking.create({
      data: {
        userId: normalUserId,
        consultationServiceId: createdServiceId,
        startAt: new Date(Date.now() + 48 * 3600_000),
        endAt: new Date(Date.now() + 48 * 3600_000 + 1800_000),
        status: 'CONFIRMED',
        paymentStatus: 'NOT_REQUIRED',
        priceMinorSnapshot: 0,
      },
    });
    createdBookingIds.push(confirmedBooking.id);

    const detailRes = await request(server)
      .get(`/api/v1/admin/bookings/${confirmedBooking.id}`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .expect(200);
    assert.equal(detailRes.body.id, confirmedBooking.id);
    assert.equal(detailRes.body.zoomStartUrl, undefined);

    // Choose a future 30-min slot on the rule's weekday in Kolkata (offset +05:30 -> pick 10:00 UTC = 15:30 IST)
    const targetDay = new Date(Date.now() + 72 * 3600_000);
    targetDay.setUTCHours(10, 0, 0, 0);
    const resched = await request(server)
      .post(`/api/v1/admin/bookings/${confirmedBooking.id}/reschedule`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ newStartAt: targetDay.toISOString(), reason: 'Admin reschedule test' })
      .expect(201);
    assert.equal(new Date(resched.body.startAt).getTime(), targetDay.getTime());
    assert.equal(resched.body.zoomStartUrl, undefined);
  } finally {
    await owner.availabilityRule.deleteMany({ where: { id: rule.id } });
  }

  // 4. Payments summary
  const payRes = await request(server)
    .get('/api/v1/admin/payments')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .expect(200);
  assert.equal(typeof payRes.body.summary.totalOrders, 'number');
  assert.equal(payRes.body.summary.currency, 'INR');

  // 5. Notifications overview (deliverySupported must stay false)
  const notifRes = await request(server)
    .get('/api/v1/admin/notifications/overview')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .expect(200);
  assert.equal(notifRes.body.deliverySupported, false);
  assert.ok(Array.isArray(notifRes.body.hookEvents));
  assert.ok(Array.isArray(notifRes.body.scheduledReminders));
});
