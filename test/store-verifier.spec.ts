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
