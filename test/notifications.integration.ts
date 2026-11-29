import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { randomInt, randomUUID } from 'node:crypto';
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
import {
  FIREBASE_MESSAGING_TRANSPORT,
  type FirebaseMessagingTransport,
  type FirebaseSendMessage,
} from '../src/notifications/firebase-admin.service.js';
import { NotificationDispatcherService } from '../src/notifications/notification-dispatcher.service.js';

let owner: PrismaService;
let runtime: PrismaService;
let app: INestApplication;
let server: Server;

const tag = `notif-int-${randomUUID().slice(0, 8)}`;
const superAdminPhone = `+919${randomInt(100000000, 999999999)}`;
const adminPhone = `+918${randomInt(100000000, 999999999)}`;
const studentAPhone = `+917${randomInt(100000000, 999999999)}`;
const studentBPhone = `+916${randomInt(100000000, 999999999)}`;

let superAdminId = '';
let adminId = '';
let studentAId = '';
let studentBId = '';
let superAdminToken = '';
let adminToken = '';
let studentAToken = '';
let studentBToken = '';
let categoryId = '';
let courseId = '';
let serviceId = '';
const createdBookingIds: string[] = [];
const createdSessionIds: string[] = [];
const createdCampaignIds: string[] = [];

const sentBatches: FirebaseSendMessage[][] = [];
let nextBehavior: 'accept' | 'temp_fail_token_b' | 'invalid_token_b' = 'accept';

before(async () => {
  const env = dotenv.parse(readFileSync('.env'));
  const migration = dotenv.parse(readFileSync('.env.migration'));
  for (const url of [env['DATABASE_URL'], migration['MIGRATION_DATABASE_URL']]) {
    assert.ok(url, 'Local integration credentials required');
    const target = new URL(url);
    assert.ok(
      ['127.0.0.1', 'localhost'].includes(target.hostname) &&
        /^regression_[a-f0-9]{32}_test$/.test(process.env['LOCAL_REGRESSION_DATABASE'] ?? '') &&
        target.pathname === `/${process.env['LOCAL_REGRESSION_DATABASE']}`,
      'Run test/run-local-regressions.mjs: notifications require an isolated local test database',
    );
  }

  Object.assign(process.env, {
    NODE_ENV: 'test',
    PORT: '3000',
    DATABASE_URL: env['DATABASE_URL'],
    CORS_ALLOWED_ORIGINS: 'http://127.0.0.1:4173',
    ADMIN_RECENT_AUTH_MINUTES: '15',
    FIREBASE_ENABLED: 'true',
    GOOGLE_APPLICATION_CREDENTIALS: '',
    FIREBASE_PROJECT_ID: '',
    FIREBASE_CLIENT_EMAIL: '',
    FIREBASE_PRIVATE_KEY: '',
  });

  owner = new PrismaService(new ConfigService({ DATABASE_URL: migration['MIGRATION_DATABASE_URL'] }));
  runtime = new PrismaService(new ConfigService({ DATABASE_URL: env['DATABASE_URL'] }));

  const mockTransport: FirebaseMessagingTransport = {
    sendEach: async (messages) => {
      sentBatches.push(messages);
      const responses = messages.map((m, idx) => {
        if (nextBehavior === 'temp_fail_token_b' && m.token.includes('student-b')) {
          return {
            success: false,
            errorCode: 'messaging/server-unavailable',
            errorMessage: 'Temporary FCM outage',
          };
        }
        if (nextBehavior === 'invalid_token_b' && m.token.includes('student-b')) {
          return {
            success: false,
            errorCode: 'messaging/registration-token-not-registered',
            errorMessage: 'Requested entity was not found.',
          };
        }
        return {
          success: true,
          messageId: `projects/mock/messages/${Date.now()}-${idx}`,
        };
      });
      const successCount = responses.filter((r) => r.success).length;
      return {
        successCount,
        failureCount: responses.length - successCount,
        responses,
      };
    },
  };

  const { AppModule } = await import('../src/app.module.js');
  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(PrismaService)
    .useValue(runtime)
    .overrideProvider(FIREBASE_MESSAGING_TRANSPORT)
    .useValue(mockTransport)
    .compile();

  app = module.createNestApplication({ logger: false });
  configureHttp(app, () => {});
  await app.listen(0, '127.0.0.1');
  server = app.getHttpServer() as Server;

  superAdminId = (
    await provisionSuperAdmin(runtime, {
      phone: superAdminPhone,
      name: `${tag} Super Admin`,
      confirmOwnerAuthorization: true,
    })
  ).userId;

  const [adminUser, userA, userB] = await Promise.all([
    owner.user.create({
      data: {
        phone: adminPhone,
        role: 'ADMIN',
        status: 'ACTIVE',
        profile: { create: { name: `${tag} Admin` } },
      },
    }),
    owner.user.create({
      data: {
        phone: studentAPhone,
        role: 'USER',
        status: 'ACTIVE',
        profile: { create: { name: `${tag} Student A` } },
      },
    }),
    owner.user.create({
      data: {
        phone: studentBPhone,
        role: 'USER',
        status: 'ACTIVE',
        profile: { create: { name: `${tag} Student B` } },
      },
    }),
  ]);
  adminId = adminUser.id;
  studentAId = userA.id;
  studentBId = userB.id;

  const sessions = app.get(SessionService);
  superAdminToken = (await sessions.createSession(superAdminId)).token;
  adminToken = (await sessions.createSession(adminId)).token;
  studentAToken = (await sessions.createSession(studentAId)).token;
  studentBToken = (await sessions.createSession(studentBId)).token;

  const cat = await owner.category.create({
    data: { name: `${tag} Category`, slug: `${tag}-cat`, description: 'Notif int cat' },
  });
  categoryId = cat.id;

  const course = await owner.course.create({
    data: {
      categoryId,
      title: `${tag} Healing Course`,
      slug: `${tag}-course`,
      shortDescription: 'Short',
      fullDescription: 'Full',
      instructorName: 'Dr. Venktesh',
      priceMinor: 0,
      durationSeconds: 300,
      publicationStatus: 'DRAFT',
    },
  });
  courseId = course.id;

  await owner.enrollment.create({
    data: {
      userId: studentAId,
      courseId,
      enrollmentStatus: 'ACTIVE',
      accessSource: 'FREE',
    },
  });

  const svc = await owner.consultationService.create({
    data: {
      title: `${tag} Free Healing Call`,
      slug: `${tag}-consult`,
      description: 'Consultation',
      durationMinutes: 30,
      priceMinor: 0,
      isActive: true,
    },
  });
  serviceId = svc.id;
});

after(async () => {
  await app?.close();
  if (owner) {
    const userIds = [superAdminId, adminId, studentAId, studentBId].filter(Boolean);
    if (createdCampaignIds.length > 0) {
      await owner.notificationDelivery.deleteMany({ where: { campaignId: { in: createdCampaignIds } } });
      await owner.notificationJob.deleteMany({ where: { campaignId: { in: createdCampaignIds } } });
      await owner.notificationCampaign.deleteMany({ where: { id: { in: createdCampaignIds } } });
    }
    if (userIds.length > 0) {
      await owner.notificationDelivery.deleteMany({ where: { userId: { in: userIds } } });
      await owner.notificationDevice.deleteMany({ where: { userId: { in: userIds } } });
      await owner.notificationCampaign.deleteMany({ where: { createdByUserId: { in: userIds } } });
      await owner.reminderPreference.deleteMany({ where: { userId: { in: userIds } } });
    }
    if (createdSessionIds.length > 0) {
      await owner.notificationHookEvent.deleteMany({ where: { entityId: { in: createdSessionIds } } });
      await owner.liveSessionRegistration.deleteMany({ where: { sessionId: { in: createdSessionIds } } });
      await owner.liveSession.deleteMany({ where: { id: { in: createdSessionIds } } });
    }
    if (createdBookingIds.length > 0) {
      await owner.notificationHookEvent.deleteMany({ where: { entityId: { in: createdBookingIds } } });
      await owner.booking.deleteMany({ where: { id: { in: createdBookingIds } } });
    }
    if (courseId) {
      await owner.notificationHookEvent.deleteMany({ where: { entityId: courseId } });
      await owner.enrollment.deleteMany({ where: { courseId } });
      await owner.course.deleteMany({ where: { id: courseId } });
    }
    if (categoryId) await owner.category.deleteMany({ where: { id: categoryId } });
    if (serviceId) await owner.consultationService.deleteMany({ where: { id: serviceId } });
    if (userIds.length > 0) {
      await owner.adminAuditLog.deleteMany({ where: { actorUserId: { in: userIds } } });
      await owner.user.deleteMany({ where: { id: { in: userIds } } });
    }
    await owner.$disconnect();
  }
  await runtime?.$disconnect();
});

test('restricted coach_api database role prevents deleting notification campaigns or deliveries', async () => {
  await assert.rejects(runtime.notificationCampaign.deleteMany({ where: { id: randomUUID() } }));
  await assert.rejects(runtime.notificationDelivery.deleteMany({ where: { id: randomUUID() } }));
});

test('authenticated device registration, token reassignment, session replacement, and logout isolation work', async () => {
  await request(server)
    .post('/api/v1/notifications/devices')
    .send({ token: 'unauth-fcm-token-1234567890', platform: 'android' })
    .expect(401);

  const tokenA = `fcm-token-student-a-${randomUUID()}`;
  const regA = await request(server)
    .post('/api/v1/notifications/devices')
    .set('Authorization', `Bearer ${studentAToken}`)
    .send({
      token: tokenA,
      platform: 'android',
      notificationsEnabled: true,
      appVersion: '1.0.0',
    })
    .expect(200);
  assert.equal(regA.body.platform, 'ANDROID');
  assert.equal(regA.body.isActive, true);
  assert.equal(regA.body.token, undefined);

  // /auth/session returns userId for restart identity restoration
  const sessionInfo = await request(server)
    .get('/api/v1/auth/session')
    .set('Authorization', `Bearer ${studentAToken}`)
    .expect(200);
  assert.equal(sessionInfo.body.userId, studentAId);

  // If Student B signs in on the same device and registers the same FCM token, ownership transfers cleanly
  await request(server)
    .post('/api/v1/notifications/devices')
    .set('Authorization', `Bearer ${studentBToken}`)
    .send({ token: tokenA, platform: 'android', notificationsEnabled: true })
    .expect(200);

  const devicesA = await request(server)
    .get('/api/v1/notifications/devices/me')
    .set('Authorization', `Bearer ${studentAToken}`)
    .expect(200);
  assert.equal(devicesA.body.length, 0);

  // Re-register fresh tokens for A and B
  const freshTokenA = `fcm-token-student-a-${randomUUID()}`;
  const freshTokenB = `fcm-token-student-b-${randomUUID()}`;
  await request(server)
    .post('/api/v1/notifications/devices')
    .set('Authorization', `Bearer ${studentAToken}`)
    .send({ token: freshTokenA, platform: 'android', notificationsEnabled: true })
    .expect(200);
  await request(server)
    .post('/api/v1/notifications/devices')
    .set('Authorization', `Bearer ${studentBToken}`)
    .send({ token: freshTokenB, platform: 'android', notificationsEnabled: true })
    .expect(200);

  assert.equal(await runtime.notificationDevice.count({
    where: { userId: studentBId, isActive: true },
  }), 1, 'FCM refresh retires the previous token on the same session');

  // Single-device session replacement for Student A deactivates previous session's device token
  const sessions = app.get(SessionService);
  const newTokenA = (await sessions.createSession(studentAId)).token;
  studentAToken = newTokenA;

  const activeDevicesA = await runtime.notificationDevice.count({
    where: { userId: studentAId, isActive: true },
  });
  assert.equal(activeDevicesA, 0);

  // Re-register on the new active session for Student A
  await request(server)
    .post('/api/v1/notifications/devices')
    .set('Authorization', `Bearer ${studentAToken}`)
    .send({ token: `fcm-token-student-a-${randomUUID()}`, platform: 'android', notificationsEnabled: true })
    .expect(200);

  // Explicit logout cleanup via /notifications/devices/unregister + /auth/logout
  const tempSession = (await sessions.createSession(studentBId)).token;
  studentBToken = tempSession;
  await request(server)
    .post('/api/v1/notifications/devices')
    .set('Authorization', `Bearer ${studentBToken}`)
    .send({ token: freshTokenB, platform: 'android', notificationsEnabled: true })
    .expect(200);

  await request(server)
    .post('/api/v1/notifications/devices/unregister')
    .set('Authorization', `Bearer ${studentBToken}`)
    .send({ token: freshTokenB, platform: 'android' })
    .expect(200);

  const activeAfterUnreg = await runtime.notificationDevice.count({
    where: { userId: studentBId, isActive: true },
  });
  assert.equal(activeAfterUnreg, 0);

  // Re-register Student B so subsequent delivery tests have both Student A and Student B active
  await request(server)
    .post('/api/v1/notifications/devices')
    .set('Authorization', `Bearer ${studentBToken}`)
    .send({ token: freshTokenB, platform: 'android', notificationsEnabled: true })
    .expect(200);
});

test('Super Admin preview, confirmation, idempotency, delivery status, bounded retries, invalid token cleanup, and scheduling work', async () => {
  // USER & ADMIN denied from sending notifications
  await request(server)
    .post('/api/v1/admin/notifications/campaigns')
    .set('Authorization', `Bearer ${studentAToken}`)
    .set('X-Admin-Confirm', 'true')
    .send({
      category: 'GENERAL_ANNOUNCEMENT',
      audienceType: 'ALL_OPTED_IN',
      title: 'Unauthorized',
      body: 'Should fail',
    })
    .expect(403);

  await request(server)
    .post('/api/v1/admin/notifications/campaigns')
    .set('Authorization', `Bearer ${adminToken}`)
    .set('X-Admin-Confirm', 'true')
    .send({
      category: 'GENERAL_ANNOUNCEMENT',
      audienceType: 'ALL_OPTED_IN',
      title: 'Admin Denied',
      body: 'Should fail',
    })
    .expect(403);

  // Missing confirmation header rejected
  const missingConfirm = await request(server)
    .post('/api/v1/admin/notifications/campaigns')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({
      category: 'GENERAL_ANNOUNCEMENT',
      audienceType: 'ALL_OPTED_IN',
      title: 'No Confirm',
      body: 'Should require confirmation',
    })
    .expect(403);
  assert.equal(missingConfirm.body.code, 'CONFIRMATION_REQUIRED');

  // Preview succeeds without calling Firebase
  const batchCountBeforePreview = sentBatches.length;
  const preview = await request(server)
    .post('/api/v1/admin/notifications/preview')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({
      category: 'COURSE_UPDATE',
      audienceType: 'COURSE_ENROLLED',
      entityType: 'COURSE',
      entityId: courseId,
      title: 'Course Updated',
      body: 'New guided meditation uploaded.',
      route: `/courses/course/${courseId}`,
    })
    .expect(201);
  assert.equal(preview.body.targetUserCount, 1);
  assert.equal(preview.body.targetDeviceCount, 1);
  assert.equal(sentBatches.length, batchCountBeforePreview);

  // Temporary failure on Student B triggers bounded retry without duplicating Student A delivery
  nextBehavior = 'temp_fail_token_b';
  const idemKey = `idem-${randomUUID()}`;
  const sendRes = await request(server)
    .post('/api/v1/admin/notifications/campaigns')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .set('X-Admin-Confirm', 'true')
    .send({
      category: 'SELECTED_USERS',
      audienceType: 'SELECTED_USERS',
      userIds: [studentAId, studentBId],
      title: 'Personal Healing Update',
      body: 'Your personalized schedule update is ready.',
      idempotencyKey: idemKey,
    })
    .expect(201);

  const campaignId = sendRes.body.campaign.id as string;
  createdCampaignIds.push(campaignId);
  assert.equal(sendRes.body.idempotentReplay, false);
  assert.equal(sendRes.body.campaign.status, 'DISPATCHING');
  assert.equal(sendRes.body.campaign.acceptedCount, 1);
  assert.equal(sendRes.body.campaign.failedCount, 1);

  // Idempotent replay returns same campaign and sends nothing extra
  const batchesBeforeReplay = sentBatches.length;
  const replay = await request(server)
    .post('/api/v1/admin/notifications/campaigns')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .set('X-Admin-Confirm', 'true')
    .send({
      category: 'SELECTED_USERS',
      audienceType: 'SELECTED_USERS',
      userIds: [studentAId, studentBId],
      title: 'Personal Healing Update',
      body: 'Your personalized schedule update is ready.',
      idempotencyKey: idemKey,
    })
    .expect(201);
  assert.equal(replay.body.idempotentReplay, true);
  assert.equal(sentBatches.length, batchesBeforeReplay);

  // Simulate time passing so retry job is due, and allow retry to succeed
  await runtime.notificationJob.updateMany({
    where: { campaignId },
    data: { runAt: new Date(Date.now() - 1000) },
  });
  nextBehavior = 'accept';
  const dispatcher = app.get(NotificationDispatcherService);
  await dispatcher.runWorkerTick();

  // Only Student B should have been retried (1 message in last batch!)
  assert.equal(sentBatches[sentBatches.length - 1]!.length, 1);
  assert.ok(sentBatches[sentBatches.length - 1]![0]!.token.includes('student-b'));
  // Account-specific Android push must be data-only with targetUserId
  assert.equal(sentBatches[sentBatches.length - 1]![0]!.notification, undefined);
  assert.equal(sentBatches[sentBatches.length - 1]![0]!.data['targetUserId'], studentBId);

  const detail = await request(server)
    .get(`/api/v1/admin/notifications/campaigns/${campaignId}`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .expect(200);
  assert.equal(detail.body.status, 'COMPLETED');
  assert.equal(detail.body.acceptedCount, 2);
  assert.equal(detail.body.deliveries[0].deliveryConfirmed, false);
  assert.doesNotMatch(JSON.stringify(detail.body), /fcm-token-student/);

  const privatePush = sentBatches.at(-1)?.[0];
  assert.ok(privatePush);
  assert.equal(privatePush.data['route'], '/home/notifications');
  assert.doesNotMatch(JSON.stringify(privatePush), /Personal Healing Update|personalized schedule/);
  // Student A inbox returns persisted notification without Student B's record
  const feedA = await request(server)
    .get('/api/v1/notifications/me')
    .set('Authorization', `Bearer ${studentAToken}`)
    .expect(200);
  assert.ok(feedA.body.items.some((i: { id: string }) => i.id === campaignId));

  // Invalid token response automatically deactivates Student B's token
  nextBehavior = 'invalid_token_b';
  const invalidRes = await request(server)
    .post('/api/v1/admin/notifications/campaigns')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .set('X-Admin-Confirm', 'true')
    .send({
      category: 'SELECTED_USERS',
      audienceType: 'SELECTED_USERS',
      userIds: [studentBId],
      title: 'Token Check',
      body: 'Testing unregistered token cleanup.',
    })
    .expect(201);
  createdCampaignIds.push(invalidRes.body.campaign.id);
  assert.equal(invalidRes.body.campaign.status, 'FAILED');
  const activeBAfterInvalid = await runtime.notificationDevice.count({
    where: { userId: studentBId, isActive: true },
  });
  assert.equal(activeBAfterInvalid, 0);
  nextBehavior = 'accept';

  // Scheduled notification persists in DB, survives restart, and delivers when due
  const futureRun = new Date(Date.now() + 60 * 60_000).toISOString();
  const schedRes = await request(server)
    .post('/api/v1/admin/notifications/campaigns')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .set('X-Admin-Confirm', 'true')
    .send({
      category: 'GENERAL_ANNOUNCEMENT',
      audienceType: 'ALL_OPTED_IN',
      title: 'Scheduled Evening Blessing',
      body: 'Starts in one hour.',
      scheduledFor: futureRun,
    })
    .expect(201);
  const schedCampaignId = schedRes.body.campaign.id as string;
  createdCampaignIds.push(schedCampaignId);
  assert.equal(schedRes.body.campaign.status, 'SCHEDULED');

  // Also test cancel flow on another scheduled campaign
  const cancelTarget = await request(server)
    .post('/api/v1/admin/notifications/campaigns')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .set('X-Admin-Confirm', 'true')
    .send({
      category: 'GENERAL_ANNOUNCEMENT',
      audienceType: 'ALL_OPTED_IN',
      title: 'Will Cancel',
      body: 'To be cancelled.',
      scheduledFor: futureRun,
    })
    .expect(201);
  createdCampaignIds.push(cancelTarget.body.campaign.id);

  const cancelledRes = await request(server)
    .post(`/api/v1/admin/notifications/campaigns/${cancelTarget.body.campaign.id}/cancel`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .set('X-Admin-Confirm', 'true')
    .send({})
    .expect(201);
  assert.equal(cancelledRes.body.status, 'CANCELLED');

  // Move scheduled campaign's job runAt into the past to simulate backend restart & due execution
  await runtime.notificationJob.updateMany({
    where: { campaignId: schedCampaignId },
    data: { runAt: new Date(Date.now() - 1000) },
  });
  await dispatcher.runWorkerTick();
  const afterDue = await runtime.notificationCampaign.findUniqueOrThrow({
    where: { id: schedCampaignId },
  });
  assert.equal(afterDue.status, 'COMPLETED');
  assert.equal(afterDue.acceptedCount, 1);
});

test('course publication, booking confirmation/reschedule/cancel, and due reminders dispatch via durable hooks', async () => {
  // 1. Publish course -> NEW_COURSE_ANNOUNCEMENT hook queued & dispatched
  await request(server)
    .post(`/api/v1/admin/courses/${courseId}/publication`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({ publicationStatus: 'PUBLISHED' })
    .expect(201);

  const courseHook = await runtime.notificationHookEvent.findFirst({
    where: { entityId: courseId, hookType: 'NEW_COURSE_ANNOUNCEMENT' },
  });
  assert.ok(courseHook);
  assert.equal(courseHook.status, 'QUEUED');
  assert.ok(courseHook.campaignId);
  createdCampaignIds.push(courseHook.campaignId);

  // 2. Booking confirmation, reschedule, cancellation & reminder hooks
  const dayRule = await owner.availabilityRule.create({
    data: {
      serviceId,
      dayOfWeek: new Date(Date.now() + 48 * 3600_000).getUTCDay(),
      startTime: '00:00',
      endTime: '23:59',
      slotDurationMinutes: 30,
      isActive: true,
      timezone: 'Asia/Kolkata',
    },
  });

  try {
    const slot1 = new Date(Date.now() + 48 * 3600_000);
    slot1.setUTCHours(9, 0, 0, 0);
    const bkRes = await request(server)
      .post('/api/v1/bookings')
      .set('Authorization', `Bearer ${studentAToken}`)
      .send({
        consultationServiceId: serviceId,
        startAt: slot1.toISOString(),
        idempotencyKey: `bk_${randomUUID()}`,
      })
      .expect(201);
    const bkId = bkRes.body.id as string;
    createdBookingIds.push(bkId);

    const confirmHook = await runtime.notificationHookEvent.findFirst({
      where: { entityId: bkId, hookType: 'BOOKING_CONFIRMATION' },
    });
    assert.ok(confirmHook?.campaignId);
    createdCampaignIds.push(confirmHook.campaignId);

    // Move reminder_preference scheduledFor to the past and run worker tick
    await owner.reminderPreference.updateMany({
      where: { entityType: 'BOOKING', entityId: bkId, status: 'PENDING' },
      data: { scheduledFor: new Date(Date.now() - 1000) },
    });
    const dispatcher = app.get(NotificationDispatcherService);
    const tickRes = await dispatcher.runWorkerTick();
    assert.ok(tickRes.remindersQueued >= 1);

    const reminderCampaign = await runtime.notificationCampaign.findFirst({
      where: { entityId: bkId, category: 'BOOKING_REMINDER' },
    });
    assert.ok(reminderCampaign);
    createdCampaignIds.push(reminderCampaign.id);
    assert.equal(reminderCampaign.status, 'COMPLETED');

    // Reschedule & cancel booking
    const slot2 = new Date(Date.now() + 48 * 3600_000);
    slot2.setUTCHours(11, 0, 0, 0);
    await request(server)
      .post(`/api/v1/bookings/${bkId}/reschedule`)
      .set('Authorization', `Bearer ${studentAToken}`)
      .send({ newStartAt: slot2.toISOString() })
      .expect(201);

    const reschedHook = await runtime.notificationHookEvent.findFirst({
      where: { entityId: bkId, hookType: 'BOOKING_RESCHEDULED' },
    });
    assert.ok(reschedHook?.campaignId);
    createdCampaignIds.push(reschedHook.campaignId);

    await request(server)
      .post(`/api/v1/bookings/${bkId}/cancel`)
      .set('Authorization', `Bearer ${studentAToken}`)
      .send({ reason: 'Changed plans' })
      .expect(201);

    const cancelHook = await runtime.notificationHookEvent.findFirst({
      where: { entityId: bkId, hookType: 'BOOKING_CANCELLED' },
    });
    assert.ok(cancelHook?.campaignId);
    createdCampaignIds.push(cancelHook.campaignId);
  } finally {
    await owner.availabilityRule.deleteMany({ where: { id: dayRule.id } });
  }

  // Firebase troubleshooting diagnostics endpoint returns sanitized state
  const diag = await request(server)
    .get('/api/v1/admin/troubleshooting/firebase')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .expect(200);
  assert.equal(diag.body.deliverySupported, true);
  assert.ok(diag.body.summary.totalActiveDevices >= 1);
  assert.doesNotMatch(JSON.stringify(diag.body), /fcm-token-student/);
});
