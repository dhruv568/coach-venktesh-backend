import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigService } from '@nestjs/config';
import { moneyMinor, PlatformStoreVerifier } from '../src/commerce/platform-store-verifier.js';
test('provider currency conversion rejects ambiguous precision and invalid values', () => {
  assert.equal(moneyMinor('123', 450000000), 12345);
  for (const args of [['-1', 0], ['1', 5], ['NaN', 0], ['0', 0], ['1', 1000000000]] as const) assert.throws(() => moneyMinor(args[0], args[1]));
});
test('missing credentials and unapproved live mode cannot expose store checkout', async () => {
  const disabled = new PlatformStoreVerifier(new ConfigService({ STORE_BILLING_ENABLED: 'false' }));
  assert.equal(disabled.isAvailable('apple'), false); assert.equal(disabled.isAvailable('google-play'), false);
  await assert.rejects(disabled.verify('apple', '123'));
  await assert.rejects(disabled.authenticateGoogleNotification('Bearer fake'));
  await assert.rejects(disabled.appleNotification('fake'));
  const live = new PlatformStoreVerifier(new ConfigService({ NODE_ENV: 'development', STORE_BILLING_ENABLED: 'true', STORE_BILLING_MODE: 'live', STORE_BILLING_LIVE_APPROVED: 'true' }));
  assert.equal(live.isAvailable('apple'), false); assert.equal(live.isAvailable('google-play'), false);
});


test('unreadable Google credentials cannot advertise checkout', () => {
  const verifier = new PlatformStoreVerifier(new ConfigService({ NODE_ENV: 'test', STORE_BILLING_ENABLED: 'true', STORE_BILLING_MODE: 'sandbox', GOOGLE_PLAY_PACKAGE_NAME: 'com.coachvenktesh.app', GOOGLE_PLAY_CREDENTIALS_FILE: 'missing-fixture-file.json' }));
  assert.equal(verifier.isAvailable('google-play'), false);
});

test('invalid Apple file configuration leaves valid Google configuration independent', () => {
  const directory = mkdtempSync(join(tmpdir(), 'phase45-store-'));
  try {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const file = join(directory, 'test-service-account.json');
    writeFileSync(file, JSON.stringify({ type: 'service_account', client_email: 'test@example.invalid', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) }));
    const verifier = new PlatformStoreVerifier(new ConfigService({ NODE_ENV: 'test', STORE_BILLING_ENABLED: 'true', STORE_BILLING_MODE: 'sandbox', GOOGLE_PLAY_PACKAGE_NAME: 'com.coachvenktesh.app', GOOGLE_PLAY_CREDENTIALS_FILE: file, APPLE_BUNDLE_ID: 'test.invalid', APPLE_IAP_KEY_FILE: join(directory, 'missing.p8'), APPLE_IAP_KEY_ID: 'fixture', APPLE_IAP_ISSUER_ID: 'fixture', APPLE_ROOT_CERT_FILES: 'missing.cer' }));
    assert.equal(verifier.isAvailable('apple'), false);
    assert.equal(verifier.isAvailable('google-play'), true); // Configuration only; no network/payment.
  } finally { rmSync(directory, { recursive: true }); }
});
