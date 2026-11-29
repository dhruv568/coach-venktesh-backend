import 'reflect-metadata';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { BadRequestException, HttpException, ServiceUnavailableException } from '@nestjs/common';
import { ChatAttachmentsService } from '../src/chat/chat-attachments.service.js';
import { ChatService } from '../src/chat/chat.service.js';
import { ChatRealtimePublisher } from '../src/chat/chat-realtime.publisher.js';
import { SessionService } from '../src/auth/services/session.service.js';
import { AuditService } from '../src/admin/audit.service.js';
import type { PrismaService } from '../src/database/prisma.service.js';
import { NotificationDispatcherService } from '../src/notifications/notification-dispatcher.service.js';
import { FirebaseAdminService } from '../src/notifications/firebase-admin.service.js';
import { NotificationDevicesService } from '../src/notifications/notification-devices.service.js';

describe('Phase 23 Chat unit guards and contracts', () => {
  const mockPrisma = {} as unknown as PrismaService;
  const attachments = new ChatAttachmentsService(mockPrisma);

  test('attachment policy stays disabled and validates MIME, size, filename, and voice duration', async () => {
    assert.equal(attachments.isEnabled(), false);
    const caps = attachments.getCapabilities();
    assert.equal(caps.attachmentsEnabled, false);
    assert.equal(caps.voiceEnabled, false);
    assert.equal(caps.malwareScanningRequired, true);

    await assert.rejects(
      () =>
        attachments.prepareUpload({
          kind: 'IMAGE',
          fileName: '../evil.png',
          mimeType: 'image/png',
          fileSizeBytes: 1024,
        }),
      BadRequestException,
    );

    await assert.rejects(
      () =>
        attachments.prepareUpload({
          kind: 'DOCUMENT',
          fileName: 'script.exe',
          mimeType: 'application/x-msdownload',
          fileSizeBytes: 1024,
        }),
      BadRequestException,
    );

    await assert.rejects(
      () =>
        attachments.prepareUpload({
          kind: 'VOICE',
          fileName: 'note.m4a',
          mimeType: 'audio/mp4',
          fileSizeBytes: 2048,
          durationSeconds: 900,
        }),
      BadRequestException,
    );

    await assert.rejects(
      () =>
        attachments.prepareUpload({
          kind: 'IMAGE',
          fileName: 'photo.jpg',
          mimeType: 'image/jpeg',
          fileSizeBytes: 256 * 1024,
        }),
      ServiceUnavailableException,
    );
  });

  test('message rate limiter enforces per-user threshold and ChatService validates text length/content', async () => {
    const sessions = new SessionService(mockPrisma);
    const publisher = new ChatRealtimePublisher(sessions);
    const audit = new AuditService(mockPrisma);
    const chat = new ChatService(mockPrisma, publisher, audit);

    for (let i = 0; i < 3; i++) {
      chat.enforceMessageRateLimit('user-rate-1', 3);
    }
    assert.throws(() => chat.enforceMessageRateLimit('user-rate-1', 3), HttpException);

    const fakeStudent = {
      id: '11111111-1111-4111-8111-111111111111',
      phone: '+919999999999',
      role: 'USER' as const,
      status: 'ACTIVE' as const,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    await assert.rejects(
      () =>
        chat.sendMessage({
          actor: fakeStudent,
          senderRole: 'STUDENT',
          dto: { text: '   ', clientMessageId: 'c1' },
        }),
      BadRequestException,
    );

    await assert.rejects(
      () =>
        chat.sendMessage({
          actor: fakeStudent,
          senderRole: 'STUDENT',
          dto: { text: 'x'.repeat(2001), clientMessageId: 'c2' },
        }),
      BadRequestException,
    );

    await assert.rejects(
      () =>
        chat.sendMessage({
          actor: fakeStudent,
          senderRole: 'STUDENT',
          dto: { messageType: 'VOICE', text: 'voice', clientMessageId: 'c3' },
        }),
      ServiceUnavailableException,
    );
  });

  test('NotificationDispatcherService allows /chat route for SUPPORT_CHAT_REPLY', () => {
    const firebase = { isConfiguredAndEnabled: () => false, getHealthDiagnostics: () => ({ status: 'DISABLED', summary: '' }) } as unknown as FirebaseAdminService;
    const devices = {} as unknown as NotificationDevicesService;
    const audit = new AuditService(mockPrisma);
    const dispatcher = new NotificationDispatcherService(mockPrisma, firebase, devices, audit);

    assert.equal(
      dispatcher.validateAndNormalizeRoute('SUPPORT_CHAT_REPLY', 'CHAT_CONVERSATION', 'conv-1', '/chat'),
      '/chat',
    );
    assert.equal(
      dispatcher.validateAndNormalizeRoute('SUPPORT_CHAT_REPLY', 'CHAT_CONVERSATION', 'conv-1', null),
      '/chat',
    );
  });
});
