import 'reflect-metadata';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigService } from '@nestjs/config';
import Mux from '@mux/mux-node';
import { inspectMuxConfiguration, normalizeMuxPrivateKey } from '../src/mux/mux-config.js';
import { MuxService } from '../src/mux/mux.service.js';
import type { PrismaService } from '../src/database/prisma.service.js';
import type { AuditService } from '../src/admin/audit.service.js';

const rsaPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pkcs8Pem = rsaPair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
const pkcs1Pem = rsaPair.privateKey.export({ format: 'pem', type: 'pkcs1' }).toString();
const pkcs8Der = rsaPair.privateKey.export({ format: 'der', type: 'pkcs8' });

test('normalizeMuxPrivateKey accepts PEM, escaped PEM, Base64 PEM, and Base64 DER RSA keys', () => {
  const fromPem = normalizeMuxPrivateKey(pkcs8Pem);
  assert.ok(fromPem.includes('-----BEGIN PRIVATE KEY-----'));

  const escapedPem = pkcs8Pem.replace(/\n/g, '\\n');
  assert.equal(normalizeMuxPrivateKey(escapedPem), fromPem);

  const b64Pem = Buffer.from(pkcs8Pem, 'utf8').toString('base64');
  assert.equal(normalizeMuxPrivateKey(b64Pem), fromPem);

  const fromPkcs1 = normalizeMuxPrivateKey(pkcs1Pem);
  assert.equal(fromPkcs1, fromPem);

  const b64Der = Buffer.from(pkcs8Der).toString('base64');
  assert.equal(normalizeMuxPrivateKey(b64Der), fromPem);
});

test('normalizeMuxPrivateKey rejects empty, malformed, and non-RSA keys', () => {
  assert.throws(() => normalizeMuxPrivateKey(''));
  assert.throws(() => normalizeMuxPrivateKey('not-a-private-key'));

  const ecPair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const ecPem = ecPair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  assert.throws(() => normalizeMuxPrivateKey(ecPem));
});

test('inspectMuxConfiguration differentiates Not Configured, Degraded, and Healthy safely', () => {
  const none = inspectMuxConfiguration(new ConfigService({}));
  assert.equal(none.status, 'Not Configured');
  assert.equal(none.credentialsConfigured, false);

  const degradedKey = inspectMuxConfiguration(
    new ConfigService({
      MUX_ENABLED: 'false',
      MUX_TOKEN_ID: 'tid_dummy',
      MUX_TOKEN_SECRET: 'tsec_dummy',
      MUX_ENVIRONMENT_ID: 'env_dummy',
      MUX_SIGNING_KEY_ID: 'kid_dummy',
      MUX_SIGNING_PRIVATE_KEY: 'corrupted-key',
    }),
  );
  assert.equal(degradedKey.status, 'Degraded');
  assert.equal(degradedKey.signingKeyValid, false);
  assert.ok(degradedKey.issues.some((i) => i.includes('MUX_SIGNING_PRIVATE_KEY')));

  const disabledHealthy = inspectMuxConfiguration(
    new ConfigService({
      MUX_ENABLED: 'false',
      MUX_TOKEN_ID: 'tid_dummy',
      MUX_TOKEN_SECRET: 'tsec_dummy',
      MUX_ENVIRONMENT_ID: 'env_dummy',
      MUX_SIGNING_KEY_ID: 'kid_dummy',
      MUX_SIGNING_PRIVATE_KEY: Buffer.from(pkcs8Pem, 'utf8').toString('base64'),
      MUX_WEBHOOK_SECRET: 'whsec_dummy',
    }),
  );
  assert.equal(disabledHealthy.status, 'Degraded');
  assert.equal(disabledHealthy.enabled, false);
  assert.equal(disabledHealthy.signingKeyValid, true);
  assert.ok(disabledHealthy.issues.some((i) => i.includes('MUX_ENABLED is false')));

  const fullyEnabled = inspectMuxConfiguration(
    new ConfigService({
      MUX_ENABLED: 'true',
      MUX_TOKEN_ID: 'tid_dummy',
      MUX_TOKEN_SECRET: 'tsec_dummy',
      MUX_ENVIRONMENT_ID: 'env_dummy',
      MUX_SIGNING_KEY_ID: 'kid_dummy',
      MUX_SIGNING_PRIVATE_KEY: pkcs8Pem,
      MUX_WEBHOOK_SECRET: 'whsec_dummy',
    }),
  );
  assert.equal(fullyEnabled.status, 'Healthy');
  assert.equal(fullyEnabled.enabled, true);
  assert.equal(fullyEnabled.webhookSecretConfigured, true);
});

test('MuxService signs RS256 playback tokens using normalized Base64 RSA private key and fails closed when disabled', async () => {
  const dummyPrisma = {} as PrismaService;
  const dummyAudit = {} as AuditService;

  const disabledSvc = new MuxService(
    dummyPrisma,
    new ConfigService({ MUX_ENABLED: 'false' }),
    dummyAudit,
  );
  await assert.rejects(() => disabledSvc.createSignedPlaybackAccess('pb_test_123'), /disabled/i);

  const enabledSvc = new MuxService(
    dummyPrisma,
    new ConfigService({
      MUX_ENABLED: 'true',
      MUX_TOKEN_ID: 'tid_dummy',
      MUX_TOKEN_SECRET: 'tsec_dummy',
      MUX_ENVIRONMENT_ID: 'env_dummy',
      MUX_SIGNING_KEY_ID: 'kid_dummy',
      MUX_SIGNING_PRIVATE_KEY: Buffer.from(pkcs8Pem, 'utf8').toString('base64'),
    }),
    dummyAudit,
    (opts) =>
      new Mux({
        tokenId: opts.tokenId,
        tokenSecret: opts.tokenSecret,
        jwtSigningKey: opts.jwtSigningKey,
        jwtPrivateKey: opts.jwtPrivateKey,
      }) as never,
  );

  const signed = await enabledSvc.createSignedPlaybackAccess('pb_test_123', 600);
  assert.equal(signed.provider, 'mux');
  assert.equal(signed.policy, 'signed');
  assert.equal(signed.playbackId, 'pb_test_123');
  assert.equal(signed.ttlSeconds, 600);
  assert.equal(signed.refreshAfterSeconds, 420);
  assert.ok(signed.url.startsWith('https://stream.mux.com/pb_test_123.m3u8?token='));

  const [, payloadPart] = signed.token.split('.');
  const claims = JSON.parse(Buffer.from(payloadPart!, 'base64url').toString('utf8')) as Record<string, unknown>;
  assert.equal(claims['sub'], 'pb_test_123');
  assert.equal(claims['aud'], 'v');
});
