import 'reflect-metadata';
import { generateKeyPairSync } from 'node:crypto';
import { writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { firebaseTestConfig } from './firebase-config-fixture.js';
import {
  inspectFirebaseConfiguration,
  normalizeFirebasePrivateKey,
} from '../src/notifications/firebase-config.js';
import {
  classifyFirebaseError,
  FirebaseAdminService,
} from '../src/notifications/firebase-admin.service.js';
import { NotificationDispatcherService } from '../src/notifications/notification-dispatcher.service.js';
import type { PrismaService } from '../src/database/prisma.service.js';
import type { NotificationDevicesService } from '../src/notifications/notification-devices.service.js';
import type { AuditService } from '../src/admin/audit.service.js';

function createEphemeralRsaPem(): string {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
}

test('Firebase config inspection supports env credentials, escaped newlines, base64, and local file without leaking secrets', () => {
  const pem = createEphemeralRsaPem();
  const escapedPem = pem.replace(/\n/g, '\\n');
  const base64Pem = Buffer.from(pem, 'utf8').toString('base64');

  assert.ok(normalizeFirebasePrivateKey(escapedPem).includes('-----BEGIN PRIVATE KEY-----'));
  assert.ok(normalizeFirebasePrivateKey(base64Pem).includes('-----BEGIN PRIVATE KEY-----'));
  assert.throws(() => normalizeFirebasePrivateKey('not-a-valid-key'));

  const disabled = inspectFirebaseConfiguration(firebaseTestConfig({}));
  assert.equal(disabled.status, 'Not Configured');
  assert.equal(disabled.enabled, false);

  const envConfigured = inspectFirebaseConfiguration(
    firebaseTestConfig({
      FIREBASE_ENABLED: 'true',
      FIREBASE_PROJECT_ID: 'coach-venktesh-test',
      FIREBASE_CLIENT_EMAIL: 'firebase-adminsdk@coach-venktesh-test.iam.gserviceaccount.com',
      FIREBASE_PRIVATE_KEY: escapedPem,
    }),
  );
  assert.equal(envConfigured.status, 'Healthy');
  assert.equal(envConfigured.credentialSource, 'service_account_env');
  assert.equal(envConfigured.privateKeyValid, true);
  assert.doesNotMatch(JSON.stringify(envConfigured), /BEGIN PRIVATE KEY/);

  const tempCredFile = join(tmpdir(), `firebase-test-cred-${Date.now()}.json`);
  writeFileSync(tempCredFile, JSON.stringify({ type: 'service_account', project_id: 'demo' }));
  try {
    const fileConfigured = inspectFirebaseConfiguration(
      firebaseTestConfig({
        FIREBASE_ENABLED: 'true',
        GOOGLE_APPLICATION_CREDENTIALS: tempCredFile,
      }),
    );
    assert.equal(fileConfigured.status, 'Healthy');
    assert.equal(fileConfigured.credentialSource, 'google_application_credentials');
    assert.equal(fileConfigured.credentialsFileExists, true);
  } finally {
    unlinkSync(tempCredFile);
  }

  const invalidKey = inspectFirebaseConfiguration(
    firebaseTestConfig({
      FIREBASE_ENABLED: 'true',
      FIREBASE_PROJECT_ID: 'coach-venktesh-test',
      FIREBASE_CLIENT_EMAIL: 'firebase-adminsdk@coach-venktesh-test.iam.gserviceaccount.com',
      FIREBASE_PRIVATE_KEY: 'SECRET_BAD_KEY_MATERIAL',
    }),
  );
  assert.equal(invalidKey.status, 'Degraded');
  assert.equal(invalidKey.privateKeyValid, false);
  assert.doesNotMatch(JSON.stringify(invalidKey), /SECRET_BAD_KEY_MATERIAL/);
});

test('FirebaseAdminService handles missing config gracefully and uses mocked transport when configured', async () => {
  const disabledSvc = new FirebaseAdminService(
    firebaseTestConfig({ FIREBASE_ENABLED: 'false' }),
  );
  assert.equal(await disabledSvc.ensureInitialized(), false);
  const disabledSend = await disabledSvc.sendBatch([
    { token: 'tok-1', data: { title: 'Test' } },
  ]);
  assert.equal(disabledSend.failureCount, 1);
  assert.equal(disabledSend.responses[0]?.errorCode, 'firebase/disabled');

  let sendCalls = 0;
  const enabledMockSvc = new FirebaseAdminService(
    firebaseTestConfig({ FIREBASE_ENABLED: 'true' }),
    {
      sendEach: async (messages) => {
        sendCalls++;
        return {
          successCount: messages.length,
          failureCount: 0,
          responses: messages.map((_, idx) => ({
            success: true,
            messageId: `mock-msg-${idx}`,
          })),
        };
      },
    },
  );
  assert.equal(await enabledMockSvc.ensureInitialized(), true);
  const sent = await enabledMockSvc.sendBatch([
    { token: 'tok-1', data: { title: 'Hello' } },
  ]);
  assert.equal(sendCalls, 1);
  assert.equal(sent.successCount, 1);
  assert.equal(sent.responses[0]?.messageId, 'mock-msg-0');
});

test('classifyFirebaseError distinguishes invalid tokens, temporary failures, and permanent errors', () => {
  assert.equal(
    classifyFirebaseError('messaging/registration-token-not-registered'),
    'INVALID_TOKEN',
  );
  assert.equal(
    classifyFirebaseError('messaging/invalid-registration-token'),
    'INVALID_TOKEN',
  );
  assert.equal(classifyFirebaseError('messaging/server-unavailable'), 'TEMPORARY');
  assert.equal(classifyFirebaseError('messaging/quota-exceeded'), 'TEMPORARY');
  assert.equal(classifyFirebaseError('messaging/invalid-argument'), 'PERMANENT');
});

test('NotificationDispatcherService validates internal routes and blocks credential leakage', () => {
  const dispatcher = new NotificationDispatcherService(
    {} as PrismaService,
    new FirebaseAdminService(firebaseTestConfig({})),
    {} as NotificationDevicesService,
    {} as AuditService,
  );

  assert.equal(
    dispatcher.validateAndNormalizeRoute('LIVE_SESSION_REMINDER', 'LIVE_SESSION', 'sess-1', null),
    '/home/live/sess-1',
  );
  assert.equal(
    dispatcher.validateAndNormalizeRoute('GENERAL_ANNOUNCEMENT', null, null, '/courses/learning'),
    '/courses/learning',
  );
  assert.throws(() =>
    dispatcher.validateAndNormalizeRoute('GENERAL_ANNOUNCEMENT', null, null, 'https://evil.test'),
  );
  assert.throws(() =>
    dispatcher.validateAndNormalizeRoute('GENERAL_ANNOUNCEMENT', null, null, '/super-admin'),
  );
  assert.throws(() =>
    dispatcher.validateAndNormalizeRoute('GENERAL_ANNOUNCEMENT', null, null, '/home/../secret'),
  );
});
