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
} from '../src/notifications/firebase-admin.service.js';

let owner: PrismaService;
let runtime: PrismaService;
let app: INestApplication;
let server: Server;

const tag = `p22-${randomUUID().slice(0, 8)}`;
const superAdminPhone = `+919${randomInt(100000000, 999999999)}`;
const adminPhone = `+918${randomInt(100000000, 999999999)}`;
const userAPhone = `+917${randomInt(100000000, 999999999)}`;
const userBPhone = `+916${randomInt(100000000, 999999999)}`;

let superAdminId = '';
let adminId = '';
let userAId = '';
let userBId = '';
let superAdminToken = '';
let adminToken = '';
let userAToken = '';
let userBToken = '';

let categoryId = '';
let publishedCourseId = '';
let draftCourseId = '';
let lessonId = '';
let serviceId = '';
let liveSessionId = '';
const createdCampaignIds: string[] = [];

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
    FIREBASE_ENABLED: 'true',
  });

  owner = new PrismaService(new ConfigService({ DATABASE_URL: migration['MIGRATION_DATABASE_URL'] }));
  runtime = new PrismaService(new ConfigService({ DATABASE_URL: env['DATABASE_URL'] }));

  const mockTransport: FirebaseMessagingTransport = {
    sendEach: async (messages) => ({
      successCount: messages.length,
      failureCount: 0,
      responses: messages.map((_, idx) => ({
        success: true,
        messageId: `projects/mock/messages/${Date.now()}-${idx}`,
      })),
    }),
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
      data: { phone: adminPhone, role: 'ADMIN', status: 'ACTIVE', profile: { create: { name: `${tag} Admin` } } },
    }),
    owner.user.create({
      data: { phone: userAPhone, role: 'USER', status: 'ACTIVE', profile: { create: { name: `${tag} User A` } } },
    }),
    owner.user.create({
      data: { phone: userBPhone, role: 'USER', status: 'ACTIVE', profile: { create: { name: `${tag} User B` } } },
    }),
  ]);
  adminId = adminUser.id;
  userAId = userA.id;
  userBId = userB.id;

  const sessions = new SessionService(runtime);
  superAdminToken = (await sessions.createSession(superAdminId)).token;
  adminToken = (await sessions.createSession(adminId)).token;
  userAToken = (await sessions.createSession(userAId)).token;
  userBToken = (await sessions.createSession(userBId)).token;
});

after(async () => {
  await app?.close();
  if (owner) {
    const userIds = [superAdminId, adminId, userAId, userBId].filter(Boolean);
    if (createdCampaignIds.length) {
      await owner.notificationDelivery.deleteMany({ where: { campaignId: { in: createdCampaignIds } } });
      await owner.notificationJob.deleteMany({ where: { campaignId: { in: createdCampaignIds } } });
      await owner.notificationCampaign.deleteMany({ where: { id: { in: createdCampaignIds } } });
    }
    if (userIds.length) {
      await owner.notificationDevice.deleteMany({ where: { userId: { in: userIds } } });
      await owner.adminAuditLog.deleteMany({ where: { actorUserId: { in: userIds } } });
      await owner.remoteConfigVersion.deleteMany({ where: { createdByUserId: { in: userIds } } });
    }
    if (liveSessionId) await owner.liveSession.deleteMany({ where: { id: liveSessionId } });
    if (serviceId) await owner.consultationService.deleteMany({ where: { id: serviceId } });
    const cids = [publishedCourseId, draftCourseId].filter(Boolean);
    if (cids.length) {
      await owner.lesson.deleteMany({ where: { courseId: { in: cids } } });
      await owner.course.deleteMany({ where: { id: { in: cids } } });
    }
    if (categoryId) await owner.category.deleteMany({ where: { id: categoryId } });
    if (userIds.length) await owner.user.deleteMany({ where: { id: { in: userIds } } });
    await owner.$disconnect();
  }
  await runtime?.$disconnect();
});

test('course and lesson metadata endpoints validate pricing/validity, expose Flutter fields, and preserve Mux protection', async () => {
  const catRes = await request(server)
    .post('/api/v1/admin/categories')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({ name: `${tag} Healing`, slug: `${tag}-healing`, description: 'Phase 22 category' })
    .expect(201);
  categoryId = catRes.body.id;

  // Reject originalPriceMinor < priceMinor
  await request(server)
    .post('/api/v1/admin/courses')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({
      categoryId,
      title: `${tag} Invalid Price`,
      slug: `${tag}-invalid-price`,
      shortDescription: 'Short',
      fullDescription: 'Full',
      instructorName: 'Dr. Venktesh',
      priceMinor: 20000,
      originalPriceMinor: 10000,
    })
    .expect(400);

  // Reject invalid non-HTTPS thumbnail
  await request(server)
    .post('/api/v1/admin/courses')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({
      categoryId,
      title: `${tag} Bad Thumb`,
      slug: `${tag}-bad-thumb`,
      shortDescription: 'Short',
      fullDescription: 'Full',
      instructorName: 'Dr. Venktesh',
      priceMinor: 10000,
      thumbnailReference: 'http://cdn.example.com/bad.png',
    })
    .expect(400);

  // Create course with full metadata
  const courseRes = await request(server)
    .post('/api/v1/admin/courses')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({
      categoryId,
      title: `${tag} Angel Healing`,
      slug: `${tag}-angel-healing`,
      shortDescription: 'Guided transformation',
      fullDescription: 'Deep healing curriculum',
      thumbnailReference: 'https://cdn.example.com/courses/angel.png',
      instructorName: 'Dr. Venktesh',
      priceMinor: 99900,
      originalPriceMinor: 199900,
      currency: 'INR',
      validityLabel: '1 Year Access',
      validityDays: 365,
      deliveryLabel: 'Recorded HD',
      deliveryMode: 'recorded',
      isNew: true,
      isFeatured: true,
      outcomes: ['Calm mind', 'Better sleep'],
    })
    .expect(201);
  publishedCourseId = courseRes.body.id;
  assert.equal(courseRes.body.originalPriceMinor, 199900);
  assert.equal(courseRes.body.validityDays, 365);
  assert.equal(courseRes.body.deliveryMode, 'RECORDED');
  assert.equal(courseRes.body.isNew, true);
  assert.deepEqual(courseRes.body.benefits, ['Calm mind', 'Better sleep']);

  // Create draft course (for featured-course validation later)
  const draftRes = await request(server)
    .post('/api/v1/admin/courses')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({
      categoryId,
      title: `${tag} Draft Course`,
      slug: `${tag}-draft-course`,
      shortDescription: 'Draft',
      fullDescription: 'Draft',
      instructorName: 'Dr. Venktesh',
      priceMinor: 0,
    })
    .expect(201);
  draftCourseId = draftRes.body.id;

  // Create lesson with thumbnailReference and durationSeconds
  const lessonRes = await request(server)
    .post(`/api/v1/admin/courses/${publishedCourseId}/lessons`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({
      title: 'Opening Meditation',
      description: 'First lesson',
      durationSeconds: 540,
      thumbnailReference: 'https://cdn.example.com/lessons/l1.png',
      isPreview: true,
    })
    .expect(201);
  lessonId = lessonRes.body.id;
  assert.equal(lessonRes.body.thumbnailUrl, 'https://cdn.example.com/lessons/l1.png');
  assert.equal(lessonRes.body.duration, 540);

  // Ready Mux asset and publish lesson + course
  await owner.lesson.update({
    where: { id: lessonId },
    data: {
      mediaProvider: 'mux',
      muxAssetId: `asset-${tag}`,
      muxPlaybackId: `pb-${tag}`,
      muxPlaybackPolicy: 'signed',
      videoProcessingStatus: 'READY',
    },
  });
  await request(server)
    .post(`/api/v1/admin/courses/${publishedCourseId}/lessons/${lessonId}/publish`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .expect(201);
  await request(server)
    .post(`/api/v1/admin/courses/${publishedCourseId}/publication`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({ publicationStatus: 'PUBLISHED' })
    .expect(201);

  // Public catalogue and course detail expose Flutter metadata and never leak Mux/mediaReference
  const detail = await request(server).get(`/api/v1/courses/${publishedCourseId}`).expect(200);
  assert.equal(detail.body.originalPriceMinor, 199900);
  assert.equal(detail.body.validityLabel, '1 Year Access');
  assert.equal(detail.body.validityDays, 365);
  assert.equal(detail.body.deliveryLabel, 'Recorded HD');
  assert.equal(detail.body.deliveryMode, 'RECORDED');
  assert.equal(detail.body.isNew, true);
  assert.deepEqual(detail.body.outcomes, ['Calm mind', 'Better sleep']);
  assert.deepEqual(detail.body.benefits, ['Calm mind', 'Better sleep']);
  assert.equal(detail.body.category.name, `${tag} Healing`);

  const lessons = await request(server).get(`/api/v1/courses/${publishedCourseId}/lessons`).expect(200);
  assert.equal(lessons.body.items[0].thumbnailReference, 'https://cdn.example.com/lessons/l1.png');
  assert.equal(lessons.body.items[0].thumbnailUrl, 'https://cdn.example.com/lessons/l1.png');
  assert.equal(lessons.body.items[0].durationSeconds, 540);
  assert.equal(lessons.body.items[0].duration, 540);
  assert.doesNotMatch(JSON.stringify(lessons.body), /muxPlaybackId|muxAssetId|mediaReference/);

  // Enrollment protection still blocks non-enrolled user from media-access
  await request(server)
    .get(`/api/v1/courses/${publishedCourseId}/lessons/${lessonId}/media-access`)
    .set('Authorization', `Bearer ${userAToken}`)
    .expect(403);
});

test('Super Admin dynamic homepage APIs validate inputs, enforce RBAC/confirm, and power /app-config', async () => {
  const svc = await owner.consultationService.create({
    data: {
      title: `${tag} Guidance`,
      slug: `${tag}-guidance`,
      description: 'Consultation',
      durationMinutes: 30,
      priceMinor: 5000,
    },
  });
  serviceId = svc.id;

  const live = await owner.liveSession.create({
    data: {
      title: `${tag} Live`,
      slug: `${tag}-live`,
      description: 'Live session',
      instructorName: 'Dr. Venktesh',
      startAt: new Date(Date.now() + 86400_000),
      endAt: new Date(Date.now() + 90000_000),
      durationMinutes: 60,
      publicationStatus: 'PUBLISHED',
    },
  });
  liveSessionId = live.id;

  // USER and ADMIN cannot manage homepage
  await request(server)
    .put('/api/v1/admin/homepage/social-links')
    .set('Authorization', `Bearer ${userAToken}`)
    .set('X-Admin-Confirm', 'true')
    .send({ websiteUrl: 'https://coachvenktesh.example.com' })
    .expect(403);
  await request(server)
    .put('/api/v1/admin/homepage/social-links')
    .set('Authorization', `Bearer ${adminToken}`)
    .set('X-Admin-Confirm', 'true')
    .send({ websiteUrl: 'https://coachvenktesh.example.com' })
    .expect(403);

  // Missing confirmation header rejected
  await request(server)
    .put('/api/v1/admin/homepage/social-links')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({ websiteUrl: 'https://coachvenktesh.example.com' })
    .expect(403);

  // 1. Banners with scheduling and all action types
  const pastStart = new Date(Date.now() - 3600_000).toISOString();
  const futureEnd = new Date(Date.now() + 3600_000).toISOString();
  const futureStart = new Date(Date.now() + 7200_000).toISOString();
  const laterEnd = new Date(Date.now() + 10800_000).toISOString();

  // Reject unapproved external URL in route banner
  await request(server)
    .put('/api/v1/admin/homepage/banners')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .set('X-Admin-Confirm', 'true')
    .send({
      banners: [
        {
          id: 'bad-banner',
          title: 'Bad',
          subtitle: 'Bad',
          ctaLabel: 'Go',
          ctaRoute: '/courses',
          imageUrl: 'http://insecure.example.com/a.png',
          active: true,
          order: 0,
          actionType: 'route',
        },
      ],
    })
    .expect(400);

  await request(server)
    .put('/api/v1/admin/homepage/banners')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .set('X-Admin-Confirm', 'true')
    .send({
      banners: [
        {
          id: 'banner-course',
          title: 'Angel Healing',
          description: 'Join now',
          ctaLabel: 'Enroll',
          ctaRoute: '/courses',
          imageUrl: 'https://cdn.example.com/banners/course.png',
          active: true,
          order: 0,
          actionType: 'course',
          actionTarget: publishedCourseId,
          aspectRatio: 1.77,
          publishStartAt: pastStart,
          publishEndAt: futureEnd,
        },
        {
          id: 'banner-future',
          title: 'Scheduled Future',
          description: 'Not yet visible',
          ctaLabel: 'Wait',
          ctaRoute: '/live',
          active: true,
          order: 1,
          actionType: 'live_session',
          actionTarget: liveSessionId,
          publishStartAt: futureStart,
          publishEndAt: laterEnd,
        },
        {
          id: 'banner-ext',
          title: 'External Resource',
          description: 'Official site',
          ctaLabel: 'Visit',
          ctaRoute: '/courses',
          active: true,
          order: 2,
          actionType: 'external_url',
          actionTarget: 'https://coachvenktesh.example.com/retreat',
        },
      ],
    })
    .expect(200);

  // 2. Categories with route allowlist
  await request(server)
    .put('/api/v1/admin/homepage/categories')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .set('X-Admin-Confirm', 'true')
    .send({
      homeCategories: [
        {
          id: 'bad_cat',
          title: 'Bad',
          subtitle: 'Bad',
          route: '/super-admin',
          iconKey: 'courses',
          order: 0,
          visible: true,
        },
      ],
    })
    .expect(400);

  await request(server)
    .put('/api/v1/admin/homepage/categories')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .set('X-Admin-Confirm', 'true')
    .send({
      homeCategories: [
        {
          id: 'guided_courses',
          title: 'Courses',
          subtitle: 'All programs',
          route: '/courses',
          iconKey: 'courses',
          order: 0,
          visible: true,
        },
        {
          id: 'hidden_cat',
          title: 'Hidden',
          subtitle: 'Should not appear',
          route: '/live',
          iconKey: 'live',
          order: 1,
          visible: false,
        },
      ],
    })
    .expect(200);

  // 3. Featured courses reject draft course and accept published course
  await request(server)
    .put('/api/v1/admin/homepage/featured-courses')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .set('X-Admin-Confirm', 'true')
    .send({ featuredCourseIds: [draftCourseId] })
    .expect(400);

  await request(server)
    .put('/api/v1/admin/homepage/featured-courses')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .set('X-Admin-Confirm', 'true')
    .send({ featuredCourseIds: [publishedCourseId] })
    .expect(200);

  // 4. Testimonials enforce consent and privacy protection
  await request(server)
    .post('/api/v1/admin/homepage/testimonials')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .set('X-Admin-Confirm', 'true')
    .send({
      studentName: 'Aarav',
      quote: 'Life changing session!',
      rating: 5,
      active: true,
      consentGiven: false,
    })
    .expect(400);

  await request(server)
    .post('/api/v1/admin/homepage/testimonials')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .set('X-Admin-Confirm', 'true')
    .send({
      studentName: 'Aarav aarav@example.com',
      quote: 'Great course',
      rating: 5,
      active: true,
      consentGiven: true,
    })
    .expect(400);

  await request(server)
    .post('/api/v1/admin/homepage/testimonials')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .set('X-Admin-Confirm', 'true')
    .send({
      id: 'testi-1',
      studentName: 'Meera S.',
      quote: 'Calm and transformative guidance.',
      rating: 5,
      avatarUrl: 'https://cdn.example.com/avatars/meera.png',
      active: true,
      order: 0,
      consentGiven: true,
    })
    .expect(201);

  // 5. Social media links enforce HTTPS
  await request(server)
    .put('/api/v1/admin/homepage/social-links')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .set('X-Admin-Confirm', 'true')
    .send({ instagramUrl: 'http://instagram.com/coach' })
    .expect(400);

  await request(server)
    .put('/api/v1/admin/homepage/social-links')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .set('X-Admin-Confirm', 'true')
    .send({
      instagramUrl: 'https://www.instagram.com/coachvenktesh',
      youtubeUrl: 'https://www.youtube.com/@coachvenktesh',
      facebookUrl: 'https://www.facebook.com/coachvenktesh',
      websiteUrl: 'https://coachvenktesh.example.com',
    })
    .expect(200);

  // Verify public /app-config matches Flutter RemoteConfig contract
  const publicCfg = await request(server).get('/api/v1/app-config').expect(200);
  assert.equal(publicCfg.body.banners.length, 2); // banner-future excluded by schedule
  assert.equal(publicCfg.body.banners[0].id, 'banner-course');
  assert.equal(publicCfg.body.banners[0].actionType, 'course');
  assert.equal(publicCfg.body.banners[1].actionType, 'external_url');
  assert.equal(publicCfg.body.homeCategories.length, 1);
  assert.equal(publicCfg.body.homeCategories[0].id, 'guided_courses');
  assert.deepEqual(publicCfg.body.featuredCourseIds, [publishedCourseId]);
  assert.equal(publicCfg.body.testimonials.length, 1);
  assert.equal(publicCfg.body.testimonials[0].studentName, 'Meera S.');
  assert.equal(publicCfg.body.testimonials[0].consentGiven, undefined);
  assert.equal(publicCfg.body.socialLinks.instagramUrl, 'https://www.instagram.com/coachvenktesh');
});

test('persistent notification read status tracks unreadCount, marks individual and all read, and enforces user ownership', async () => {
  await request(server)
    .post('/api/v1/notifications/devices')
    .set('Authorization', `Bearer ${userAToken}`)
    .send({ token: `fcm-p22-a-${randomUUID()}`, platform: 'android', notificationsEnabled: true })
    .expect(200);
  await request(server)
    .post('/api/v1/notifications/devices')
    .set('Authorization', `Bearer ${userBToken}`)
    .send({ token: `fcm-p22-b-${randomUUID()}`, platform: 'android', notificationsEnabled: true })
    .expect(200);

  const c1 = await request(server)
    .post('/api/v1/admin/notifications/campaigns')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .set('X-Admin-Confirm', 'true')
    .send({
      category: 'GENERAL_ANNOUNCEMENT',
      audienceType: 'ALL_OPTED_IN',
      title: 'Blessing 1',
      body: 'First message',
    })
    .expect(201);
  createdCampaignIds.push(c1.body.campaign.id);

  const c2 = await request(server)
    .post('/api/v1/admin/notifications/campaigns')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .set('X-Admin-Confirm', 'true')
    .send({
      category: 'SELECTED_USERS',
      audienceType: 'SELECTED_USERS',
      userIds: [userAId],
      title: 'Private A',
      body: 'Only for A',
    })
    .expect(201);
  createdCampaignIds.push(c2.body.campaign.id);

  const feedA1 = await request(server)
    .get('/api/v1/notifications/me')
    .set('Authorization', `Bearer ${userAToken}`)
    .expect(200);
  assert.equal(feedA1.body.unreadCount, 2);
  assert.equal(feedA1.body.items.length, 2);
  assert.equal(feedA1.body.items[0].isRead, false);
  assert.equal(feedA1.body.items[0].readAt, null);

  // User B cannot mark User A's private notification as read
  await request(server)
    .patch(`/api/v1/notifications/me/${c2.body.campaign.id}/read`)
    .set('Authorization', `Bearer ${userBToken}`)
    .expect(404);

  // User A marks c2 as read
  const markOne = await request(server)
    .patch(`/api/v1/notifications/me/${c2.body.campaign.id}/read`)
    .set('Authorization', `Bearer ${userAToken}`)
    .expect(200);
  assert.equal(markOne.body.isRead, true);
  assert.ok(markOne.body.readAt);
  assert.equal(markOne.body.unreadCount, 1);

  const unreadRes = await request(server)
    .get('/api/v1/notifications/me/unread-count')
    .set('Authorization', `Bearer ${userAToken}`)
    .expect(200);
  assert.equal(unreadRes.body.unreadCount, 1);

  // User A marks all remaining as read
  const markAll = await request(server)
    .post('/api/v1/notifications/me/read-all')
    .set('Authorization', `Bearer ${userAToken}`)
    .expect(200);
  assert.equal(markAll.body.unreadCount, 0);
  assert.equal(markAll.body.updatedCount, 1);

  // User B still has their own unread notification
  const unreadB = await request(server)
    .get('/api/v1/notifications/me/unread-count')
    .set('Authorization', `Bearer ${userBToken}`)
    .expect(200);
  assert.equal(unreadB.body.unreadCount, 1);
});
