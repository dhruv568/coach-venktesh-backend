import 'reflect-metadata';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigService } from '@nestjs/config';
import { inspectZoomConfiguration } from '../src/zoom/zoom-config.js';
import { ZoomService, type ZoomHttpTransport } from '../src/zoom/zoom.service.js';
import type { PrismaService } from '../src/database/prisma.service.js';
import type { AuditService } from '../src/admin/audit.service.js';
import type { NotificationHooksService } from '../src/notifications/notification-hooks.service.js';

function baseConfig(overrides: Record<string, string> = {}): ConfigService {
  return new ConfigService({
    ZOOM_ENABLED: 'true',
    ZOOM_ACCOUNT_ID: 'acct_test_123',
    ZOOM_CLIENT_ID: 'cid_test_123',
    ZOOM_CLIENT_SECRET: 'csec_super_secret_should_never_leak',
    ZOOM_HOST_USER_ID: 'coach@example.com',
    ZOOM_WEBHOOK_SECRET: 'whsec_test_secret_123',
    ...overrides,
  });
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

test('Zoom OAuth rejection never calls the meeting endpoint or returns a meeting', async () => {
  const calls: string[] = [];
  const transport: ZoomHttpTransport = async (url) => { calls.push(url); return jsonResponse({ reason: 'invalid_client' }, 401); };
  const service = new ZoomService({} as PrismaService, baseConfig(), {} as AuditService, {} as NotificationHooksService, transport);
  await assert.rejects(() => service.createMeeting({ topic: 'Test', startAt: new Date(), durationMinutes: 60, timezone: 'UTC' }), /OAuth authentication failed/);
  assert.deepEqual(calls, ['https://zoom.us/oauth/token']);
});

test('inspectZoomConfiguration differentiates Not Configured, Degraded, and Healthy without leaking secrets', () => {
  const none = inspectZoomConfiguration(new ConfigService({}));
  assert.equal(none.status, 'Not Configured');
  assert.equal(none.enabled, false);

  const secretMarker = 'ZOOM_SECRET_NEVER_EXPOSE';
  const disabled = inspectZoomConfiguration(
    baseConfig({
      ZOOM_ENABLED: 'false',
      ZOOM_CLIENT_SECRET: secretMarker,
    }),
  );
  assert.equal(disabled.status, 'Degraded');
  assert.equal(disabled.enabled, false);
  assert.ok(disabled.issues.some((i) => i.includes('ZOOM_ENABLED is false')));
  assert.doesNotMatch(JSON.stringify(disabled), new RegExp(secretMarker));

  const missingHost = inspectZoomConfiguration(
    baseConfig({
      ZOOM_HOST_USER_ID: '',
    }),
  );
  assert.equal(missingHost.status, 'Degraded');
  assert.equal(missingHost.hostUserConfigured, false);

  const healthy = inspectZoomConfiguration(baseConfig());
  assert.equal(healthy.status, 'Healthy');
  assert.equal(healthy.enabled, true);
  assert.equal(healthy.oauthCredentialsConfigured, true);
  assert.equal(healthy.hostUserConfigured, true);
  assert.equal(healthy.webhookSecretConfigured, true);
  assert.doesNotMatch(JSON.stringify(healthy), /csec_super_secret_should_never_leak/);
});

test('ZoomService fails closed when ZOOM_ENABLED=false and performs no network requests', async () => {
  let called = false;
  const transport: ZoomHttpTransport = async () => {
    called = true;
    return jsonResponse({});
  };

  const svc = new ZoomService(
    {} as PrismaService,
    baseConfig({ ZOOM_ENABLED: 'false' }),
    {} as AuditService,
    {} as NotificationHooksService,
    transport,
  );

  await assert.rejects(
    () =>
      svc.createMeeting({
        topic: 'Meditation',
        startAt: new Date('2026-12-01T10:00:00.000Z'),
        durationMinutes: 60,
      }),
    /disabled/i,
  );
  assert.equal(called, false);
});

test('ZoomService caches OAuth token, renews proactively near expiry, and refreshes on 401', async () => {
  let now = 1_700_000_000_000;
  let tokenCounter = 0;
  let apiCalls = 0;
  let force401Once = false;

  const transport: ZoomHttpTransport = async (url, init) => {
    if (url.startsWith('https://zoom.us/oauth/token')) {
      tokenCounter += 1;
      assert.equal(init.method, 'POST');
      const headers = init.headers as Record<string, string>;
      assert.ok(headers['Authorization']?.startsWith('Basic '));
      return jsonResponse({
        access_token: `tok_${tokenCounter}`,
        token_type: 'bearer',
        expires_in: 3600,
      });
    }

    apiCalls += 1;
    const headers = init.headers as Record<string, string>;
    if (force401Once) {
      force401Once = false;
      return jsonResponse({ message: 'Invalid access token' }, 401);
    }
    assert.equal(headers['Authorization'], `Bearer tok_${tokenCounter}`);

    if (url.includes('/meetings?') && init.method === 'GET') {
      return jsonResponse({
        meetings: [
          {
            id: 99887766,
            topic: 'Angel Healing',
            start_time: '2026-12-01T10:00:00Z',
            duration: 60,
            timezone: 'Asia/Kolkata',
            join_url: 'https://zoom.us/j/99887766',
          },
        ],
      });
    }

    return jsonResponse({
      id: 99887766,
      uuid: 'uuid-1',
      host_id: 'coach@example.com',
      topic: 'Angel Healing',
      start_time: '2026-12-01T10:00:00Z',
      duration: 60,
      timezone: 'Asia/Kolkata',
      join_url: 'https://zoom.us/j/99887766',
      start_url: 'https://zoom.us/s/99887766?zak=host_zak_secret',
    });
  };

  const svc = new ZoomService(
    {} as PrismaService,
    baseConfig(),
    {} as AuditService,
    {} as NotificationHooksService,
    transport,
    () => now,
  );

  // 1st + 2nd calls reuse cached token tok_1
  await svc.listMeetings();
  await svc.getMeeting('99887766');
  assert.equal(tokenCounter, 1);
  assert.equal(apiCalls, 2);

  // Advance clock within 60s expiry buffer -> triggers proactive renewal to tok_2
  now += 3_550_000;
  await svc.getMeeting('99887766');
  assert.equal(tokenCounter, 2);

  // Simulate upstream 401 -> invalidates cache, fetches tok_3, retries once
  force401Once = true;
  const meeting = await svc.getMeeting('99887766');
  assert.equal(tokenCounter, 3);
  assert.equal(meeting.id, '99887766');
});

test('ZoomService supports create, update, and cancel meeting lifecycle and handles 429 + timeouts safely', async () => {
  let mode: 'ok' | 'rate_limit_then_ok' | 'hang' = 'ok';
  let attempt = 0;

  const transport: ZoomHttpTransport = async (url, init) => {
    if (url.startsWith('https://zoom.us/oauth/token')) {
      return jsonResponse({ access_token: 'tok_crud', expires_in: 3600 });
    }
    if (mode === 'hang') {
      return await new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    }
    if (mode === 'rate_limit_then_ok' && attempt === 0) {
      attempt += 1;
      return jsonResponse({ message: 'Rate limited' }, 429, { 'retry-after': '0' });
    }
    if (init.method === 'POST' && url.includes('/users/coach%40example.com/meetings')) {
      return jsonResponse({
        id: 123456789,
        uuid: 'uuid-create',
        topic: 'Full Moon Meditation',
        start_time: '2026-12-05T14:30:00Z',
        duration: 45,
        timezone: 'Asia/Kolkata',
        join_url: 'https://zoom.us/j/123456789',
        start_url: 'https://zoom.us/s/123456789?zak=secret',
      });
    }
    if (init.method === 'PATCH' && url.endsWith('/meetings/123456789')) {
      return new Response(null, { status: 204 });
    }
    if (init.method === 'GET' && url.endsWith('/meetings/123456789')) {
      return jsonResponse({
        id: 123456789,
        uuid: 'uuid-create',
        topic: 'Updated Meditation',
        start_time: '2026-12-06T14:30:00Z',
        duration: 60,
        timezone: 'Asia/Kolkata',
        join_url: 'https://zoom.us/j/123456789',
        start_url: 'https://zoom.us/s/123456789?zak=secret2',
      });
    }
    if (init.method === 'DELETE' && url.endsWith('/meetings/123456789')) {
      return new Response(null, { status: 204 });
    }
    return jsonResponse({ message: 'Unexpected call' }, 400);
  };

  const svc = new ZoomService(
    {} as PrismaService,
    baseConfig(),
    {} as AuditService,
    {} as NotificationHooksService,
    transport,
    () => 1_700_000_000_000,
    50,
  );

  const created = await svc.createMeeting({
    topic: 'Full Moon Meditation',
    startAt: new Date('2026-12-05T14:30:00Z'),
    durationMinutes: 45,
    timezone: 'Asia/Kolkata',
  });
  assert.equal(created.id, '123456789');
  assert.equal(created.joinUrl, 'https://zoom.us/j/123456789');

  mode = 'rate_limit_then_ok';
  const updated = await svc.updateMeeting('123456789', {
    topic: 'Updated Meditation',
    durationMinutes: 60,
  });
  assert.equal(updated.topic, 'Updated Meditation');
  assert.equal(attempt, 1);

  mode = 'ok';
  const cancelled = await svc.cancelMeeting('123456789');
  assert.equal(cancelled.deleted, true);

  mode = 'hang';
  await assert.rejects(
    () => svc.getMeeting('123456789'),
    /timed out/i,
  );
});

test('ZoomService webhook handles endpoint.url_validation and enforces signature & replay protection', async () => {
  const nowSec = 1_700_000_000;
  const svc = new ZoomService(
    {} as PrismaService,
    baseConfig(),
    {} as AuditService,
    {} as NotificationHooksService,
    undefined,
    () => nowSec * 1000,
  );

  // 1a. Unsigned CRC validation challenge
  const crcBody = Buffer.from(
    JSON.stringify({
      event: 'endpoint.url_validation',
      payload: { plainToken: 'qgg8vlvZRS6UYooatFL8Aw' },
    }),
    'utf8',
  );
  const crcRes = await svc.handleWebhook(crcBody, {});
  const expectedEncrypted = createHmac('sha256', 'whsec_test_secret_123')
    .update('qgg8vlvZRS6UYooatFL8Aw')
    .digest('hex');
  assert.deepEqual(crcRes, {
    plainToken: 'qgg8vlvZRS6UYooatFL8Aw',
    encryptedToken: expectedEncrypted,
  });

  // 1b. Signed CRC validation challenge (Zoom Marketplace standard headers)
  const signedCrcSig = `v0=${createHmac('sha256', 'whsec_test_secret_123')
    .update(`v0:${nowSec}:${crcBody.toString('utf8')}`)
    .digest('hex')}`;
  const signedCrcRes = await svc.handleWebhook(crcBody, {
    'x-zm-request-timestamp': String(nowSec),
    'x-zm-signature': signedCrcSig,
  });
  assert.deepEqual(signedCrcRes, crcRes);

  // 1c. Reject signed CRC with invalid signature or orphan timestamp header
  await assert.rejects(
    () =>
      svc.handleWebhook(crcBody, {
        'x-zm-request-timestamp': String(nowSec),
        'x-zm-signature': 'v0=badbadbad',
      }),
    /Invalid Zoom webhook signature/i,
  );
  await assert.rejects(
    () =>
      svc.handleWebhook(crcBody, {
        'x-zm-request-timestamp': String(nowSec),
      }),
    /Missing or invalid Zoom webhook signature headers/i,
  );

  // 1d. Reject HMAC-oracle plainToken payloads on endpoint.url_validation
  const oracleBody = Buffer.from(
    JSON.stringify({
      event: 'endpoint.url_validation',
      payload: { plainToken: `v0:${nowSec}:{"event":"meeting.deleted"}` },
    }),
    'utf8',
  );
  await assert.rejects(() => svc.handleWebhook(oracleBody, {}), /Invalid Zoom url_validation plainToken/i);

  // 1e. Support ZOOM_WEBHOOK_SECRET_TOKEN alias when ZOOM_WEBHOOK_SECRET is omitted
  const aliasSvc = new ZoomService(
    {} as PrismaService,
    baseConfig({ ZOOM_WEBHOOK_SECRET: '', ZOOM_WEBHOOK_SECRET_TOKEN: 'whsec_alias_secret_456' }),
    {} as AuditService,
    {} as NotificationHooksService,
    undefined,
    () => nowSec * 1000,
  );
  const aliasRes = await aliasSvc.handleWebhook(crcBody, {});
  assert.equal(
    aliasRes.encryptedToken,
    createHmac('sha256', 'whsec_alias_secret_456').update('qgg8vlvZRS6UYooatFL8Aw').digest('hex'),
  );

  // 1f. Missing webhook secret fails closed (503)
  const missingSecretSvc = new ZoomService(
    {} as PrismaService,
    baseConfig({ ZOOM_WEBHOOK_SECRET: '' }),
    {} as AuditService,
    {} as NotificationHooksService,
    undefined,
    () => nowSec * 1000,
  );
  await assert.rejects(() => missingSecretSvc.handleWebhook(crcBody, {}), /not configured/i);

  // 2. Reject invalid signature and missing signature headers on regular events
  const eventBody = Buffer.from(
    JSON.stringify({
      event: 'meeting.started',
      event_ts: nowSec * 1000,
      payload: { object: { id: 123456789 } },
    }),
    'utf8',
  );
  await assert.rejects(
    () =>
      svc.handleWebhook(eventBody, {
        'x-zm-request-timestamp': String(nowSec),
        'x-zm-signature': 'v0=deadbeef',
      }),
    /Invalid Zoom webhook signature/i,
  );
  await assert.rejects(() => svc.handleWebhook(eventBody, {}), /Missing or invalid Zoom webhook signature headers/i);

  // 3. Reject stale timestamp (> 300s replay protection)
  const staleTs = nowSec - 600;
  const staleSig = `v0=${createHmac('sha256', 'whsec_test_secret_123')
    .update(`v0:${staleTs}:${eventBody.toString('utf8')}`)
    .digest('hex')}`;
  await assert.rejects(
    () =>
      svc.handleWebhook(eventBody, {
        'x-zm-request-timestamp': String(staleTs),
        'x-zm-signature': staleSig,
      }),
    /replay window/i,
  );
});

test('ZoomService acknowledges promptly within response window when processing stalls and records retryable failures durably', async () => {
  const nowSec = 1_700_000_000;
  const rows = new Map<string, Record<string, unknown>>();
  let mode: 'slow' | 'tx_error' = 'slow';

  const mockPrisma = {
    zoomWebhookEvent: {
      createMany: async ({ data }: { data: Array<Record<string, unknown>> }) => {
        const row = data[0]!;
        const exists = Array.from(rows.values()).some(
          (r) => r['eventId'] === row['eventId'] || r['payloadHash'] === row['payloadHash'],
        );
        if (exists) return { count: 0 };
        rows.set(String(row['id']), { ...row });
        return { count: 1 };
      },
      findFirst: async () => null,
      findUnique: async ({ where }: { where: { id: string } }) => rows.get(where.id) ?? null,
      updateMany: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = rows.get(where.id);
        if (!row) return { count: 0 };
        row['status'] = data['status'];
        row['lockedAt'] = data['lockedAt'];
        row['lockedBy'] = data['lockedBy'];
        row['lastAttemptAt'] = data['lastAttemptAt'];
        row['attemptCount'] = Number(row['attemptCount'] ?? 0) + 1;
        return { count: 1 };
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = rows.get(where.id)!;
        Object.assign(row, data);
        return row;
      },
    },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      if (mode === 'slow') {
        await new Promise((resolve) => setTimeout(resolve, 90));
      } else if (mode === 'tx_error') {
        throw new Error('Transient database lock timeout');
      }
      const tx = {
        liveSession: { findUnique: async () => null },
        booking: { findUnique: async () => null },
        zoomWebhookEvent: {
          update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
            const row = rows.get(where.id)!;
            Object.assign(row, data);
            return row;
          },
        },
      };
      return fn(tx);
    },
  } as unknown as PrismaService;

  const svc = new ZoomService(
    mockPrisma,
    baseConfig(),
    {} as AuditService,
    {} as NotificationHooksService,
    undefined,
    () => nowSec * 1000,
    undefined,
    20,
  );

  // 1. Slow DB processing returns 200 queued ack well inside deadline and completes durably in background
  const slowRaw = Buffer.from(
    JSON.stringify({
      event: 'meeting.started',
      event_ts: nowSec * 1000,
      payload: { object: { id: 777111222 } },
    }),
    'utf8',
  );
  const slowSig = `v0=${createHmac('sha256', 'whsec_test_secret_123')
    .update(`v0:${nowSec}:${slowRaw.toString('utf8')}`)
    .digest('hex')}`;
  const startMs = Date.now();
  const slowAck = await svc.handleWebhook(slowRaw, {
    'x-zm-request-timestamp': String(nowSec),
    'x-zm-signature': slowSig,
  });
  const elapsedMs = Date.now() - startMs;
  assert.ok(elapsedMs < 75, `Expected bounded ack, took ${elapsedMs}ms`);
  assert.deepEqual(slowAck, {
    received: true,
    duplicate: false,
    queued: true,
    eventType: 'meeting.started',
    status: 'PROCESSING',
  });
  await new Promise((resolve) => setTimeout(resolve, 120));
  const storedSlow = Array.from(rows.values())[0]!;
  assert.equal(storedSlow['status'], 'IGNORED');

  // 2. Transient processing failure persists durable RETRY_SCHEDULED row instead of losing event
  mode = 'tx_error';
  const errRaw = Buffer.from(
    JSON.stringify({
      event: 'meeting.ended',
      event_ts: (nowSec + 1) * 1000,
      payload: { object: { id: 777111333 } },
    }),
    'utf8',
  );
  const errSig = `v0=${createHmac('sha256', 'whsec_test_secret_123')
    .update(`v0:${nowSec}:${errRaw.toString('utf8')}`)
    .digest('hex')}`;
  const errAck = await svc.handleWebhook(errRaw, {
    'x-zm-request-timestamp': String(nowSec),
    'x-zm-signature': errSig,
  });
  assert.equal(errAck.received, true);
  assert.equal(errAck.status, 'RETRY_SCHEDULED');
  const retryRow = Array.from(rows.values()).find((r) => r['eventType'] === 'meeting.ended')!;
  assert.equal(retryRow['status'], 'RETRY_SCHEDULED');
  assert.ok(retryRow['nextRetryAt'] instanceof Date);
});

test('ZoomService signs participant Meeting SDK JWT strictly on backend and fails closed without SDK credentials', () => {
  const unconfigured = new ZoomService(
    {} as never,
    baseConfig({}),
    {} as never,
    {} as never,
  );
  assert.throws(
    () => unconfigured.generateMeetingSdkJoinPayload({ meetingIdOrUrl: '98765432100', passcode: '123456', displayName: 'Devotee' }),
    (err: unknown) => err instanceof Error && err.message.includes('not configured'),
  );

  const secret = 'sdk_secret_must_never_leak_987654';
  const configured = new ZoomService(
    {} as never,
    baseConfig({
      ZOOM_MEETING_SDK_KEY: 'sdk_key_public_client_id',
      ZOOM_MEETING_SDK_SECRET: secret,
    }),
    {} as never,
    {} as never,
    undefined,
    () => 1_800_000_000_000,
  );
  const payload = configured.generateMeetingSdkJoinPayload({
    meetingIdOrUrl: '987 6543 2100',
    passcode: '654321',
    displayName: 'Ananya',
    customMeetingTitle: 'Heal Daily',
  });
  assert.equal(payload.provider, 'zoom_meeting_sdk');
  assert.equal(payload.meetingNumber, '98765432100');
  assert.equal(payload.customMeetingTitle, 'Heal Daily');
  assert.doesNotMatch(JSON.stringify(payload), new RegExp(secret));
  const [headerB64, bodyB64, sig] = payload.sdkJwt.split('.');
  const claims = JSON.parse(Buffer.from(bodyB64!, 'base64url').toString('utf8')) as Record<string, unknown>;
  assert.equal(claims['sdkKey'], 'sdk_key_public_client_id');
  assert.equal(claims['mn'], '98765432100');
  assert.equal(claims['role'], 0);
  const expectedSig = createHmac('sha256', secret).update(`${headerB64}.${bodyB64}`).digest('base64url');
  assert.equal(sig, expectedSig);
});
