import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { createHmac, generateKeyPairSync, randomInt, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import dotenv from 'dotenv';
import Mux from '@mux/mux-node';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import type { Server } from 'node:http';
import request from 'supertest';
import { PrismaService } from '../src/database/prisma.service.js';
import { SessionService } from '../src/auth/services/session.service.js';
import { configureHttp } from '../src/common/http.js';
import { provisionSuperAdmin } from '../src/admin/provision-super-admin.js';
import { MUX_CLIENT_FACTORY, type MuxClientFactory } from '../src/mux/mux.service.js';

let owner: PrismaService;
let runtime: PrismaService;
let app: INestApplication;
let server: Server;

const tag = `mux-int-${randomUUID().slice(0, 8)}`;
const superAdminPhone = `+919${randomInt(100000000, 999999999)}`;
const studentPhone = `+917${randomInt(100000000, 999999999)}`;
const webhookSecret = `whsec_${randomUUID().replace(/-/g, '')}`;
const { privateKey: ephemeralRsaPrivate } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const ephemeralPem = ephemeralRsaPrivate.export({ format: 'pem', type: 'pkcs8' }).toString();

let superAdminId = '';
let studentId = '';
let superAdminToken = '';
let studentToken = '';
let categoryId = '';
let courseId = '';
let moduleId = '';
let lessonId = '';

const createdUploadIds: string[] = [];
const cancelledUploadIds: string[] = [];
const deletedAssetIds: string[] = [];
const webhookEventIds: string[] = [];

const mockUploadStatusById = new Map<string, { id: string; status: string; asset_id?: string }>();
const mockAssetById = new Map<
  string,
  {
    id: string;
    status: string;
    duration?: number;
    playback_ids?: Array<{ id: string; policy: string }>;
  }
>();

function signMuxWebhook(payload: string, secret: string, ts = Math.floor(Date.now() / 1000)): string {
  const mac = createHmac('sha256', secret).update(`${ts}.${payload}`).digest('hex');
  return `t=${ts},v1=${mac}`;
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
    CORS_ALLOWED_ORIGINS: 'http://127.0.0.1:4173',
    ADMIN_RECENT_AUTH_MINUTES: '15',
    MUX_ENABLED: 'true',
    MUX_TOKEN_ID: 'test_mux_token_id',
    MUX_TOKEN_SECRET: 'test_mux_token_secret',
    MUX_ENVIRONMENT_ID: 'test_mux_env_id',
    MUX_SIGNING_KEY_ID: 'test_signing_key_id',
    MUX_SIGNING_PRIVATE_KEY: Buffer.from(ephemeralPem, 'utf8').toString('base64'),
    MUX_WEBHOOK_SECRET: webhookSecret,
  });

  owner = new PrismaService(new ConfigService({ DATABASE_URL: migration['MIGRATION_DATABASE_URL'] }));
  runtime = new PrismaService(new ConfigService({ DATABASE_URL: env['DATABASE_URL'] }));

  const mockFactory: MuxClientFactory = (opts) => {
    const sdk = new Mux({
      tokenId: opts.tokenId,
      tokenSecret: opts.tokenSecret,
      jwtSigningKey: opts.jwtSigningKey,
      jwtPrivateKey: opts.jwtPrivateKey,
      webhookSecret: opts.webhookSecret,
    });
    return {
      video: {
        uploads: {
          create: async () => {
            const id = `up_${randomUUID().slice(0, 12)}`;
            createdUploadIds.push(id);
            mockUploadStatusById.set(id, { id, status: 'waiting' });
            return { id, status: 'waiting', url: `https://storage.googleapis.com/mux-uploads-test/${id}` };
          },
          retrieve: async (uploadId: string) =>
            mockUploadStatusById.get(uploadId) ?? { id: uploadId, status: 'waiting' },
          cancel: async (uploadId: string) => {
            cancelledUploadIds.push(uploadId);
            mockUploadStatusById.set(uploadId, { id: uploadId, status: 'cancelled' });
            return { id: uploadId, status: 'cancelled' };
          },
        },
        assets: {
          retrieve: async (assetId: string) =>
            mockAssetById.get(assetId) ?? { id: assetId, status: 'preparing' },
          delete: async (assetId: string) => {
            deletedAssetIds.push(assetId);
          },
          list: async () => ({ data: Array.from(mockAssetById.values()).slice(0, 1) }),
        },
      },
      jwt: {
        signPlaybackId: (playbackId: string, config?: { type?: 'video'; expiration?: string }) =>
          sdk.jwt.signPlaybackId(playbackId, config),
      },
      webhooks: {
        unwrap: (body, headers, secret) => sdk.webhooks.unwrap(body, headers, secret) as never,
      },
    };
  };

  const { AppModule } = await import('../src/app.module.js');
  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(PrismaService)
    .useValue(runtime)
    .overrideProvider(MUX_CLIENT_FACTORY)
    .useValue(mockFactory)
    .compile();

  app = module.createNestApplication({ rawBody: true, logger: false });
  configureHttp(app, () => {});
  await app.listen(0, '127.0.0.1');
  server = app.getHttpServer() as Server;

  const provisioned = await provisionSuperAdmin(runtime, {
    phone: superAdminPhone,
    name: `${tag} Super Admin`,
    confirmOwnerAuthorization: true,
  });
  superAdminId = provisioned.userId;

  const student = await owner.user.create({
    data: {
      phone: studentPhone,
      role: 'USER',
      status: 'ACTIVE',
      profile: { create: { name: `${tag} Student` } },
    },
  });
  studentId = student.id;

  const sessions = app.get(SessionService);
  superAdminToken = (await sessions.createSession(superAdminId)).token;
  studentToken = (await sessions.createSession(studentId)).token;

  const cat = await owner.category.create({
    data: { name: `${tag} Category`, slug: `${tag}-cat`, description: 'Mux test category' },
  });
  categoryId = cat.id;

  const course = await owner.course.create({
    data: {
      categoryId,
      title: `${tag} Course`,
      slug: `${tag}-course`,
      shortDescription: 'Short',
      fullDescription: 'Full',
      instructorName: 'Dr. Venktesh',
      priceMinor: 0,
      durationSeconds: 0,
      visibility: 'PUBLIC',
      publicationStatus: 'DRAFT',
    },
  });
  courseId = course.id;

  const mod = await owner.courseModule.create({
    data: { courseId, title: 'Module 1', displayOrder: 1 },
  });
  moduleId = mod.id;

  const lesson = await owner.lesson.create({
    data: {
      courseId,
      moduleId,
      title: 'Lesson 1',
      description: 'Mux lifecycle lesson',
      displayOrder: 1,
      durationSeconds: 0,
      publicationStatus: 'DRAFT',
    },
  });
  lessonId = lesson.id;
});

after(async () => {
  await app?.close();
  if (owner) {
    if (webhookEventIds.length) {
      await owner.muxWebhookEvent.deleteMany({ where: { eventId: { in: webhookEventIds } } });
    }
    if (lessonId) {
      await owner.lessonVideoHistory.deleteMany({ where: { lessonId } });
      await owner.lesson.deleteMany({ where: { id: lessonId } });
    }
    if (moduleId) await owner.courseModule.deleteMany({ where: { id: moduleId } });
    if (courseId) {
      await owner.enrollment.deleteMany({ where: { courseId } });
      await owner.course.deleteMany({ where: { id: courseId } });
    }
    if (categoryId) await owner.category.deleteMany({ where: { id: categoryId } });
    const userIds = [superAdminId, studentId].filter(Boolean);
    if (userIds.length) {
      await owner.troubleshootingOperation.deleteMany({ where: { actorUserId: { in: userIds } } });
      await owner.adminAuditLog.deleteMany({ where: { actorUserId: { in: userIds } } });
      await owner.user.deleteMany({ where: { id: { in: userIds } } });
    }
    await owner.$disconnect();
  }
  await runtime?.$disconnect();
});

test('direct upload creation and cancellation track state without touching large media on backend', async () => {
  const createRes1 = await request(server)
    .post(`/api/v1/admin/courses/${courseId}/lessons/${lessonId}/mux-upload`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({
      fileName: 'intro.mp4',
      mimeType: 'video/mp4',
      fileSizeBytes: 1024 * 1024,
      videoTitle: 'Intro Lecture',
      videoDescription: 'Signed Mux video',
    })
    .expect(201);

  assert.ok(createRes1.body.uploadUrl.startsWith('https://storage.googleapis.com/mux-uploads-test/'));
  assert.equal(createRes1.body.playbackPolicy, 'signed');
  assert.equal(createRes1.body.status, 'UPLOADING');

  const cancelRes = await request(server)
    .post(`/api/v1/admin/courses/${courseId}/lessons/${lessonId}/mux-upload/cancel`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .expect(201);
  assert.equal(cancelRes.body.videoProcessingStatus, 'CANCELLED');
  assert.ok(cancelledUploadIds.includes(createRes1.body.uploadId));
});

test('signed webhooks verify signatures, prevent duplicates/out-of-order updates, and enforce ready-only publishing', async () => {
  // Cannot publish while not READY
  await request(server)
    .post(`/api/v1/admin/courses/${courseId}/lessons/${lessonId}/publish`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .expect(400);

  // Create fresh direct upload
  const upRes = await request(server)
    .post(`/api/v1/admin/courses/${courseId}/lessons/${lessonId}/mux-upload`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({ fileName: 'main.mp4', mimeType: 'video/mp4', fileSizeBytes: 2048 })
    .expect(201);
  const uploadId = upRes.body.uploadId as string;
  const assetId = `asset_${randomUUID().slice(0, 10)}`;
  const playbackId = `pb_${randomUUID().slice(0, 10)}`;

  // Unsigned webhook request rejected
  const unsignedBody = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'video.upload.asset_created', data: { id: uploadId, asset_id: assetId } });
  await request(server)
    .post('/api/v1/webhooks/mux')
    .set('Content-Type', 'application/json')
    .send(unsignedBody)
    .expect(401);

  // Valid upload.asset_created webhook
  const evt1Id = `evt_${randomUUID()}`;
  webhookEventIds.push(evt1Id);
  const body1 = JSON.stringify({
    id: evt1Id,
    type: 'video.upload.asset_created',
    created_at: new Date().toISOString(),
    data: { id: uploadId, asset_id: assetId },
  });
  const wh1 = await request(server)
    .post('/api/v1/webhooks/mux')
    .set('Content-Type', 'application/json')
    .set('mux-signature', signMuxWebhook(body1, webhookSecret))
    .send(body1)
    .expect(200);
  assert.equal(wh1.body.duplicate, false);
  assert.equal(wh1.body.status, 'PROCESSED');

  // Valid asset.ready webhook
  const evt2Id = `evt_${randomUUID()}`;
  webhookEventIds.push(evt2Id);
  const body2 = JSON.stringify({
    id: evt2Id,
    type: 'video.asset.ready',
    created_at: new Date().toISOString(),
    data: {
      id: assetId,
      upload_id: uploadId,
      passthrough: lessonId,
      duration: 325.4,
      playback_ids: [{ id: playbackId, policy: 'signed' }],
    },
  });
  mockAssetById.set(assetId, {
    id: assetId,
    status: 'ready',
    duration: 325.4,
    playback_ids: [{ id: playbackId, policy: 'signed' }],
  });

  await request(server)
    .post('/api/v1/webhooks/mux')
    .set('Content-Type', 'application/json')
    .set('mux-signature', signMuxWebhook(body2, webhookSecret))
    .send(body2)
    .expect(200);

  // Duplicate event delivery is idempotent
  const dup = await request(server)
    .post('/api/v1/webhooks/mux')
    .set('Content-Type', 'application/json')
    .set('mux-signature', signMuxWebhook(body2, webhookSecret))
    .send(body2)
    .expect(200);
  assert.equal(dup.body.duplicate, true);

  // Out-of-order upload.asset_created does not downgrade READY status
  const evt3Id = `evt_${randomUUID()}`;
  webhookEventIds.push(evt3Id);
  const body3 = JSON.stringify({
    id: evt3Id,
    type: 'video.upload.asset_created',
    created_at: new Date().toISOString(),
    data: { id: uploadId, asset_id: assetId },
  });
  await request(server)
    .post('/api/v1/webhooks/mux')
    .set('Content-Type', 'application/json')
    .set('mux-signature', signMuxWebhook(body3, webhookSecret))
    .send(body3)
    .expect(200);

  const afterReady = await runtime.lesson.findUniqueOrThrow({ where: { id: lessonId } });
  assert.equal(afterReady.videoProcessingStatus, 'READY');
  assert.equal(afterReady.durationSeconds, 325);
  assert.equal(afterReady.muxPlaybackId, playbackId);

  // Publish lesson and course
  await request(server)
    .post(`/api/v1/admin/courses/${courseId}/lessons/${lessonId}/publish`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .expect(201);
  await request(server)
    .post(`/api/v1/admin/courses/${courseId}/publication`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({ publicationStatus: 'PUBLISHED' })
    .expect(201);
});

test('playback access enforces enrollment, active session, signed JWT issuance, admin preview, troubleshooting, and safe archive', async () => {
  // Unenrolled student cannot obtain playback token
  await request(server)
    .get(`/api/v1/courses/${courseId}/lessons/${lessonId}/media-access`)
    .set('Authorization', `Bearer ${studentToken}`)
    .expect(403);

  // Enroll student
  await owner.enrollment.create({
    data: {
      userId: studentId,
      courseId,
      enrollmentStatus: 'ACTIVE',
      accessSource: 'ADMIN_GRANT',
    },
  });

  const accessRes = await request(server)
    .get(`/api/v1/courses/${courseId}/lessons/${lessonId}/media-access`)
    .set('Authorization', `Bearer ${studentToken}`)
    .expect(200);
  assert.equal(accessRes.body.provider, 'mux');
  assert.equal(accessRes.body.policy, 'signed');
  assert.ok(accessRes.body.url.includes('https://stream.mux.com/'));
  assert.ok(accessRes.body.url.includes('?token='));
  assert.ok(typeof accessRes.body.refreshAfterSeconds === 'number');

  // Admin preview succeeds
  const previewRes = await request(server)
    .get(`/api/v1/admin/courses/${courseId}/lessons/${lessonId}/preview-media`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .expect(200);
  assert.equal(previewRes.body.policy, 'signed');

  // Revoked session is blocked from refreshing token
  const sessions = app.get(SessionService);
  await sessions.revokeAllUserSessions(studentId, 'REVOKED');
  await request(server)
    .get(`/api/v1/courses/${courseId}/lessons/${lessonId}/media-access`)
    .set('Authorization', `Bearer ${studentToken}`)
    .expect(401);

  // Mux diagnostics and playback repair check work
  const diagRes = await request(server)
    .get('/api/v1/admin/troubleshooting/mux')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .expect(200);
  assert.equal(diagRes.body.configuration.status, 'Healthy');
  assert.equal(diagRes.body.connectivity.reachable, true);
  assert.ok(diagRes.body.webhooks.processedCount >= 1);

  const checkRepair = await request(server)
    .post('/api/v1/admin/troubleshooting/actions/recheck_mux_playback_availability/execute')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .set('X-Admin-Confirm', 'true')
    .send({ targetId: lessonId })
    .expect(201);
  assert.equal(checkRepair.body.executionResult.tokenMintable, true);

  // Safe archive requires confirmation header and writes history
  await request(server)
    .post(`/api/v1/admin/courses/${courseId}/lessons/${lessonId}/mux-archive`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({ deleteRemoteAsset: true })
    .expect(403);

  const archiveRes = await request(server)
    .post(`/api/v1/admin/courses/${courseId}/lessons/${lessonId}/mux-archive`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .set('X-Admin-Confirm', 'true')
    .send({ deleteRemoteAsset: true })
    .expect(201);
  assert.equal(archiveRes.body.videoProcessingStatus, 'ARCHIVED');
  assert.equal(archiveRes.body.publicationStatus, 'DRAFT');
  assert.equal(deletedAssetIds.length, 1);

  const history = await runtime.lessonVideoHistory.findMany({ where: { lessonId } });
  assert.ok(history.some((h) => h.action === 'ARCHIVED'));
});
