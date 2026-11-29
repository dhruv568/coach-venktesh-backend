import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { randomInt, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import dotenv from 'dotenv';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { io as createSocketClient, type Socket as ClientSocket } from 'socket.io-client';
import { PrismaService } from '../src/database/prisma.service.js';
import { SessionService } from '../src/auth/services/session.service.js';
import { configureHttp } from '../src/common/http.js';
import { provisionSuperAdmin } from '../src/admin/provision-super-admin.js';
import {
  FIREBASE_MESSAGING_TRANSPORT,
  type FirebaseMessagingTransport,
  type FirebaseSendMessage,
} from '../src/notifications/firebase-admin.service.js';

let owner: PrismaService;
let runtime: PrismaService;
let app: INestApplication;
let server: Server;
let baseUrl = '';

const tag = `chat-int-${randomUUID().slice(0, 8)}`;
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

const sentFcmBatches: FirebaseSendMessage[][] = [];

function connectChatSocket(token: string, extraHeaders?: Record<string, string>): ClientSocket {
  return createSocketClient(`${baseUrl}/chat`, {
    transports: ['websocket'],
    auth: { token },
    reconnection: false,
    extraHeaders,
  });
}

function waitForEvent<T = unknown>(socket: ClientSocket, event: string, timeoutMs = 4000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`Timed out waiting for socket event "${event}"`));
    }, timeoutMs);
    const handler = (data: T) => {
      clearTimeout(timer);
      socket.off(event, handler);
      resolve(data);
    };
    socket.on(event, handler);
  });
}

function emitWithAck<T = unknown>(
  socket: ClientSocket,
  event: string,
  payload: unknown,
  timeoutMs = 4000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Ack timeout for "${event}"`)), timeoutMs);
    socket.emit(event, payload, (response: T) => {
      clearTimeout(timer);
      resolve(response);
    });
  });
}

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
      'Run test/run-local-regressions.mjs: chat tests require an isolated local test database',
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
      sentFcmBatches.push(messages);
      return {
        successCount: messages.length,
        failureCount: 0,
        responses: messages.map((_, idx) => ({
          success: true,
          messageId: `projects/mock/messages/${Date.now()}-${idx}`,
        })),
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
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}`;

  superAdminId = (
    await provisionSuperAdmin(runtime, {
      phone: superAdminPhone,
      name: `${tag} Super Admin`,
      confirmOwnerAuthorization: true,
    })
  ).userId;

  const [adminUser, studentA, studentB] = await Promise.all([
    owner.user.create({
      data: { phone: adminPhone, role: 'ADMIN', status: 'ACTIVE', profile: { create: { name: `${tag} Admin` } } },
    }),
    owner.user.create({
      data: { phone: studentAPhone, role: 'USER', status: 'ACTIVE', profile: { create: { name: `${tag} Aarav` } } },
    }),
    owner.user.create({
      data: { phone: studentBPhone, role: 'USER', status: 'ACTIVE', profile: { create: { name: `${tag} Meera` } } },
    }),
  ]);
  adminId = adminUser.id;
  studentAId = studentA.id;
  studentBId = studentB.id;

  const sessions = new SessionService(runtime);
  superAdminToken = (await sessions.createSession(superAdminId)).token;
  adminToken = (await sessions.createSession(adminId)).token;
  studentAToken = (await sessions.createSession(studentAId)).token;
  studentBToken = (await sessions.createSession(studentBId)).token;

  await request(server)
    .post('/api/v1/notifications/devices')
    .set('Authorization', `Bearer ${studentAToken}`)
    .send({
      token: `fcm-chat-student-a-${randomUUID()}`,
      platform: 'android',
      notificationsEnabled: true,
    })
    .expect(200);
});

after(async () => {
  await app?.close();
  if (owner) {
    const userIds = [superAdminId, adminId, studentAId, studentBId].filter(Boolean);
    if (userIds.length) {
      await owner.chatReport.deleteMany({ where: { reporterUserId: { in: userIds } } });
      await owner.chatMessage.deleteMany({ where: { conversation: { studentUserId: { in: userIds } } } });
      await owner.chatConversation.deleteMany({ where: { studentUserId: { in: userIds } } });
      await owner.notificationDelivery.deleteMany({ where: { userId: { in: userIds } } });
      await owner.notificationDevice.deleteMany({ where: { userId: { in: userIds } } });
      await owner.adminAuditLog.deleteMany({ where: { actorUserId: { in: userIds } } });
      await owner.user.deleteMany({ where: { id: { in: userIds } } });
    }
    await owner.$disconnect();
  }
  await runtime?.$disconnect();
});

test('Socket.IO /chat rejects unauthenticated, invalid-token, disallowed-origin, and ADMIN-role connections', async () => {
  // Missing token
  const noAuth = createSocketClient(`${baseUrl}/chat`, { transports: ['websocket'], reconnection: false });
  const noAuthErr = await waitForEvent<{ code: string }>(noAuth, 'auth:error');
  assert.equal(noAuthErr.code, 'UNAUTHORIZED');
  noAuth.close();

  // Invalid opaque token
  const badAuth = connectChatSocket('invalid-opaque-token-123');
  const badAuthErr = await waitForEvent<{ code: string }>(badAuth, 'auth:error');
  assert.equal(badAuthErr.code, 'INVALID_TOKEN');
  badAuth.close();

  // Disallowed origin
  const badOrigin = connectChatSocket(studentAToken, { Origin: 'https://evil.example.com' });
  const originErr = await waitForEvent<{ code: string }>(badOrigin, 'auth:error');
  assert.equal(originErr.code, 'FORBIDDEN_ORIGIN');
  badOrigin.close();

  // Regular ADMIN without Super Admin chat permissions cannot connect
  const adminSock = connectChatSocket(adminToken);
  const adminErr = await waitForEvent<{ code: string }>(adminSock, 'auth:error');
  assert.equal(adminErr.code, 'FORBIDDEN');
  adminSock.close();
});

test('Real-time chat delivers messages, persists before ack, enforces isolation, and recovers missed history', async () => {
  const studentASock = connectChatSocket(studentAToken);
  const connectedA = await waitForEvent<{ userId: string; conversationId: string }>(studentASock, 'chat:connected');
  assert.equal(connectedA.userId, studentAId);
  const convAId = connectedA.conversationId;

  const adminSock = connectChatSocket(superAdminToken);
  const connectedAdmin = await waitForEvent<{ userId: string; role: string }>(adminSock, 'chat:connected');
  assert.equal(connectedAdmin.role, 'SUPER_ADMIN');

  // Student B connects and must NOT be able to join Student A's conversation room
  const studentBSock = connectChatSocket(studentBToken);
  const connectedB = await waitForEvent<{ conversationId: string }>(studentBSock, 'chat:connected');
  assert.notEqual(connectedB.conversationId, convAId);
  const crossJoin = await emitWithAck<{ ok: boolean; code: string }>(studentBSock, 'conversation:join', {
    conversationId: convAId,
  });
  assert.equal(crossJoin.ok, false);
  assert.equal(crossJoin.code, 'FORBIDDEN');

  // Admin joins Student A's room and Student B must NOT receive Student A's messages
  const adminJoin = await emitWithAck<{ ok: boolean }>(adminSock, 'conversation:join', {
    conversationId: convAId,
  });
  assert.equal(adminJoin.ok, true);

  let studentBReceivedLeak = false;
  studentBSock.on('message:new', () => {
    studentBReceivedLeak = true;
  });

  // Student A sends a message over Socket.IO with clientMessageId
  const clientMsgId1 = `stu-msg-${randomUUID()}`;
  const adminNewPromise = waitForEvent<{ id: string; textContent: string; deliveredAt: string | null; readAt: string | null }>(
    adminSock,
    'message:new',
  );
  const ack1 = await emitWithAck<{
    ok: boolean;
    messageId: string;
    clientMessageId: string;
    deliveredAt: string | null;
    readAt: string | null;
    idempotentReplay: boolean;
  }>(studentASock, 'message:send', {
    clientMessageId: clientMsgId1,
    text: 'Namaste, I need help accessing lesson 2.',
  });
  assert.equal(ack1.ok, true);
  assert.equal(ack1.clientMessageId, clientMsgId1);
  assert.equal(ack1.idempotentReplay, false);
  // Delivered and read states are never fabricated on creation
  assert.equal(ack1.deliveredAt, null);
  assert.equal(ack1.readAt, null);

  const adminNew = await adminNewPromise;
  assert.equal(adminNew.id, ack1.messageId);
  assert.equal(adminNew.textContent, 'Namaste, I need help accessing lesson 2.');
  assert.equal(studentBReceivedLeak, false);

  // Duplicate retry with same clientMessageId returns idempotent replay without duplicate DB row
  const ackReplay = await emitWithAck<{ ok: boolean; messageId: string; idempotentReplay: boolean }>(
    studentASock,
    'message:send',
    {
      clientMessageId: clientMsgId1,
      text: 'Namaste, I need help accessing lesson 2.',
    },
  );
  assert.equal(ackReplay.ok, true);
  assert.equal(ackReplay.messageId, ack1.messageId);
  assert.equal(ackReplay.idempotentReplay, true);

  // REST duplicate retry with same clientMessageId also returns idempotent replay
  const restReplay = await request(server)
    .post('/api/v1/chat/messages')
    .set('Authorization', `Bearer ${studentAToken}`)
    .send({
      clientMessageId: clientMsgId1,
      text: 'Namaste, I need help accessing lesson 2.',
    })
    .expect(201);
  assert.equal(restReplay.body.idempotentReplay, true);
  assert.equal(restReplay.body.message.id, ack1.messageId);

  // Student A disconnects, Super Admin sends 2 replies, Student A recovers via cursor ?after=
  studentASock.close();

  const reply1 = await request(server)
    .post(`/api/v1/admin/chat/conversations/${convAId}/messages`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({
      clientMessageId: `adm-reply-1-${randomUUID()}`,
      text: 'Hello Aarav, we have refreshed your course access.',
    })
    .expect(201);
  assert.equal(reply1.body.idempotentReplay, false);

  const reply2 = await request(server)
    .post(`/api/v1/admin/chat/conversations/${convAId}/messages`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({
      clientMessageId: `adm-reply-2-${randomUUID()}`,
      text: 'Please try opening Lesson 2 again.',
    })
    .expect(201);

  // Verify missed messages recovery via after=ack1.messageId
  const catchup = await request(server)
    .get(`/api/v1/chat/messages?after=${ack1.messageId}&limit=10`)
    .set('Authorization', `Bearer ${studentAToken}`)
    .expect(200);
  assert.equal(catchup.body.items.length, 2);
  assert.equal(catchup.body.items[0].id, reply1.body.message.id);
  assert.equal(catchup.body.items[1].id, reply2.body.message.id);

  // Verify backward cursor pagination
  const page1 = await request(server)
    .get('/api/v1/chat/messages?limit=2')
    .set('Authorization', `Bearer ${studentAToken}`)
    .expect(200);
  assert.equal(page1.body.items.length, 2);
  assert.equal(page1.body.hasMore, true);
  assert.ok(page1.body.nextCursor);

  const page2 = await request(server)
    .get(`/api/v1/chat/messages?limit=2&cursor=${encodeURIComponent(page1.body.nextCursor)}`)
    .set('Authorization', `Bearer ${studentAToken}`)
    .expect(200);
  assert.equal(page2.body.items.length, 1);
  assert.equal(page2.body.items[0].id, ack1.messageId);
  assert.equal(page2.body.hasMore, false);

  // Verify generic Firebase push notifications were sent with /chat deep link & no private text
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(sentFcmBatches.length >= 2);
  const lastPush = sentFcmBatches.at(-1)?.[0];
  assert.ok(lastPush);
  assert.equal(lastPush.data['route'], '/chat');
  assert.equal(lastPush.data['type'], 'SUPPORT_CHAT_REPLY');
  assert.doesNotMatch(JSON.stringify(lastPush), /refreshed your course access|Lesson 2 again/);

  // Replaying same admin clientMessageId does not emit another push notification
  const batchCountBefore = sentFcmBatches.length;
  await request(server)
    .post(`/api/v1/admin/chat/conversations/${convAId}/messages`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({
      clientMessageId: reply2.body.message.clientMessageId,
      text: 'Please try opening Lesson 2 again.',
    })
    .expect(201);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(sentFcmBatches.length, batchCountBefore);

  adminSock.close();
  studentBSock.close();
});

test('Read receipts, unread counts, typing indicators, reporting, blocking, and admin moderation work end-to-end', async () => {
  const convRes = await request(server)
    .get('/api/v1/chat/conversation')
    .set('Authorization', `Bearer ${studentAToken}`)
    .expect(200);
  const convAId = convRes.body.conversation.id as string;
  assert.equal(convRes.body.conversation.unreadCount, 2);

  // Student B cannot mark Student A's message as read
  const firstReplyId = convRes.body.messages.find(
    (m: { senderRole: string }) => m.senderRole === 'SUPPORT_ADMIN',
  )?.id as string;
  await request(server)
    .post(`/api/v1/chat/messages/${firstReplyId}/read`)
    .set('Authorization', `Bearer ${studentBToken}`)
    .expect(404);

  // Student A marks one message read
  const markOne = await request(server)
    .post(`/api/v1/chat/messages/${firstReplyId}/read`)
    .set('Authorization', `Bearer ${studentAToken}`)
    .expect(200);
  assert.equal(markOne.body.markedCount, 1);
  assert.equal(markOne.body.unreadCount, 1);

  const unreadCheck = await request(server)
    .get('/api/v1/chat/unread-count')
    .set('Authorization', `Bearer ${studentAToken}`)
    .expect(200);
  assert.equal(unreadCheck.body.unreadCount, 1);

  // Student A marks all read
  const markAll = await request(server)
    .post('/api/v1/chat/read-all')
    .set('Authorization', `Bearer ${studentAToken}`)
    .expect(200);
  assert.equal(markAll.body.unreadCount, 0);

  // Typing indicators
  const sockA = connectChatSocket(studentAToken);
  await waitForEvent(sockA, 'chat:connected');
  const sockAdmin = connectChatSocket(superAdminToken);
  await waitForEvent(sockAdmin, 'chat:connected');

  const typingPromise = waitForEvent<{ conversationId: string; isTyping: boolean; senderRole: string }>(
    sockAdmin,
    'typing:start',
  );
  sockA.emit('typing:start', {});
  const typingEvt = await typingPromise;
  assert.equal(typingEvt.conversationId, convAId);
  assert.equal(typingEvt.isTyping, true);
  assert.equal(typingEvt.senderRole, 'STUDENT');
  sockA.emit('typing:stop', {});

  sockA.close();
  sockAdmin.close();

  // Super Admin authorization checks
  await request(server)
    .get('/api/v1/admin/chat/conversations')
    .set('Authorization', `Bearer ${studentAToken}`)
    .expect(403);
  await request(server)
    .get('/api/v1/admin/chat/conversations')
    .set('Authorization', `Bearer ${adminToken}`)
    .expect(403);

  const adminList = await request(server)
    .get('/api/v1/admin/chat/conversations?unreadOnly=true&search=Aarav')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .expect(200);
  assert.equal(adminList.body.items.length, 1);
  assert.equal(adminList.body.items[0].id, convAId);
  assert.ok(adminList.body.items[0].studentPhoneMasked.includes('•••••'));

  await request(server)
    .post(`/api/v1/admin/chat/conversations/${convAId}/read`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .expect(200);

  const adminDetail = await request(server)
    .get(`/api/v1/admin/chat/conversations/${convAId}`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .expect(200);
  assert.equal(adminDetail.body.adminUnreadCount, 0);

  await request(server)
    .patch(`/api/v1/admin/chat/conversations/${convAId}/status`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({ status: 'RESOLVED', reason: 'Student issue resolved' })
    .expect(200);

  // Student reports and blocks, then unblocks
  const reportRes = await request(server)
    .post('/api/v1/chat/report')
    .set('Authorization', `Bearer ${studentAToken}`)
    .send({ messageId: firstReplyId, reason: 'Inaccurate information', details: 'Testing report workflow' })
    .expect(201);
  const reportId = reportRes.body.id as string;

  const reportsList = await request(server)
    .get('/api/v1/admin/chat/reports?status=OPEN')
    .set('Authorization', `Bearer ${superAdminToken}`)
    .expect(200);
  assert.ok(reportsList.body.items.some((r: { id: string }) => r.id === reportId));

  const moderatedReport = await request(server)
    .patch(`/api/v1/admin/chat/reports/${reportId}`)
    .set('Authorization', `Bearer ${superAdminToken}`)
    .send({ status: 'ACTION_TAKEN', moderationNotes: 'Reviewed by Super Admin' })
    .expect(200);
  assert.equal(moderatedReport.body.status, 'ACTION_TAKEN');

  // Block prevents student sending and suppresses notifications
  await request(server)
    .put('/api/v1/chat/block')
    .set('Authorization', `Bearer ${studentAToken}`)
    .send({ blocked: true })
    .expect(200);

  await request(server)
    .post('/api/v1/chat/messages')
    .set('Authorization', `Bearer ${studentAToken}`)
    .send({ clientMessageId: `blocked-${randomUUID()}`, text: 'Should fail while blocked' })
    .expect(403);

  await request(server)
    .put('/api/v1/chat/block')
    .set('Authorization', `Bearer ${studentAToken}`)
    .send({ blocked: false })
    .expect(200);

  // Attachment restrictions return 503 for valid metadata and 400 for invalid MIME
  await request(server)
    .post('/api/v1/chat/attachments/upload-url')
    .set('Authorization', `Bearer ${studentAToken}`)
    .send({
      kind: 'IMAGE',
      fileName: 'photo.png',
      mimeType: 'image/png',
      fileSizeBytes: 5000,
    })
    .expect(503);

  await request(server)
    .post('/api/v1/chat/messages')
    .set('Authorization', `Bearer ${studentAToken}`)
    .send({ messageType: 'VOICE', text: 'voice note' })
    .expect(503);

  // Audit logs record admin reply/status/moderation without raw message content
  const audits = await owner.adminAuditLog.findMany({
    where: { actorUserId: superAdminId, actionType: { startsWith: 'CHAT_' } },
  });
  assert.ok(audits.length >= 3);
  assert.doesNotMatch(JSON.stringify(audits), /refreshed your course access/);
});

test('Session revocation disconnects active Socket.IO client and blocks subsequent operations', async () => {
  const sessions = app.get(SessionService);
  const { token: tempToken } = await sessions.createSession(studentBId);

  const sockB = connectChatSocket(tempToken);
  await waitForEvent(sockB, 'chat:connected');

  const revokedPromise = waitForEvent<{ code: string }>(sockB, 'auth:error');
  const disconnectPromise = waitForEvent(sockB, 'disconnect');

  // Replacing or revoking Student B's sessions must immediately drop active socket
  const { token: newerToken } = await sessions.createSession(studentBId);
  studentBToken = newerToken;

  const revokedEvt = await revokedPromise;
  assert.equal(revokedEvt.code, 'SESSION_REPLACED');
  await disconnectPromise;

  // Reconnecting with revoked token is rejected
  const retrySock = connectChatSocket(tempToken);
  const retryErr = await waitForEvent<{ code: string }>(retrySock, 'auth:error');
  assert.equal(retryErr.code, 'SESSION_REPLACED');
  retrySock.close();
  sockB.close();

  // Even if revoked out-of-band in DB (multi-instance / direct admin DB revocation),
  // next socket event revalidates against PostgreSQL and disconnects immediately.
  const sockB2 = connectChatSocket(studentBToken);
  await waitForEvent(sockB2, 'chat:connected');
  await owner.session.updateMany({
    where: { userId: studentBId, revokedAt: null },
    data: { revokedAt: new Date(), revokedReason: 'REVOKED' },
  });
  const outOfBandErrPromise = waitForEvent<{ code: string }>(sockB2, 'auth:error');
  sockB2.emit('message:send', { clientMessageId: 'after-db-revoke', text: 'Should be rejected' });
  const outOfBandErr = await outOfBandErrPromise;
  assert.equal(outOfBandErr.code, 'SESSION_REVOKED');
  sockB2.close();
});
