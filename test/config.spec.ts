import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateEnvironment } from '../src/config/environment.js';

const valid = { NODE_ENV: 'test', PORT: '3000', DATABASE_URL: 'postgresql://test_role:fixture_only@127.0.0.1:5432/fixture_test', CORS_ALLOWED_ORIGINS: '' };

test('development/test configuration is explicit and localhost by default', () => {
  const config = validateEnvironment(valid);
  assert.equal(config.PORT, 3000);
  assert.equal(config.BIND_HOST, '127.0.0.1');
  assert.equal(config.CORS_ALLOWED_ORIGINS, '');
});
test('missing/invalid configuration fails without revealing supplied values', () => {
  for (const change of [
    { NODE_ENV: 'unknown' }, { NODE_ENV: undefined }, { PORT: '0' }, { PORT: '65536' }, { PORT: '3000oops' },
    { DATABASE_URL: '' }, { DATABASE_URL: 'https://host/db' }, { DATABASE_URL: 'postgresql://host/db' },
    { DATABASE_POOL_MAX: '0' }, { DATABASE_POOL_MAX: '51' }, { DATABASE_POOL_MAX: 'abc' },
    { DATABASE_CONNECTION_TIMEOUT_MS: '500' }, { DATABASE_QUERY_TIMEOUT_MS: '999' },
    { CORS_ALLOWED_ORIGINS: '*' }, { CORS_ALLOWED_ORIGINS: 'https://example.test/path' }, { BIND_HOST: 'public-host' },
  ]) {
    assert.throws(() => validateEnvironment({ ...valid, ...change }));
  }
  assert.throws(() => validateEnvironment({ ...valid, DATABASE_URL: 'SECRET_MARKER' }), error => error instanceof Error && !error.message.includes('SECRET_MARKER'));
  assert.equal(validateEnvironment({ ...valid, DATABASE_POOL_MAX: '8', DATABASE_CONNECTION_TIMEOUT_MS: '5000' }).NODE_ENV, 'test');
});
test('production rejects insecure database and CORS settings', () => {
  assert.throws(() => validateEnvironment({ ...valid, NODE_ENV: 'production' }));
  assert.throws(() => validateEnvironment({ ...valid, NODE_ENV: 'production', CORS_ALLOWED_ORIGINS: 'http://example.test' }));
  assert.throws(() => validateEnvironment({ ...valid, NODE_ENV: 'production', CORS_ALLOWED_ORIGINS: 'https://example.test' }));
  const production = validateEnvironment({ ...valid, NODE_ENV: 'production', DATABASE_URL: 'postgresql://app:fixture_only@db.example.test/app?sslmode=verify-full', CORS_ALLOWED_ORIGINS: 'https://example.test' });
  assert.equal(production.NODE_ENV, 'production');
});

test('production rejects ambiguous TLS or database identity settings', () => {
  const config = { ...valid, NODE_ENV: 'production', CORS_ALLOWED_ORIGINS: 'https://example.test' };
  const url = new URL(valid.DATABASE_URL);
  url.searchParams.set('sslmode', 'verify-full');
  for (const suffix of ['&sslmode=disable', '&user=postgres']) {
    assert.throws(() => validateEnvironment({ ...config, DATABASE_URL: url.href + suffix }));
  }
});

test('payment environment validation enforces production safety locks and key-environment isolation', () => {
  const prodBase = {
    ...valid,
    NODE_ENV: 'production',
    DATABASE_URL: 'postgresql://app:fixture_only@db.example.test/app?sslmode=verify-full',
    CORS_ALLOWED_ORIGINS: 'https://example.test',
  };

  assert.equal(
    validateEnvironment({ ...prodBase, PAYMENTS_ENABLED: 'false', PAYMENT_PROVIDER: 'razorpay' }).NODE_ENV,
    'production',
  );

  for (const badProd of [
    { PAYMENTS_ENABLED: 'invalid' },
    { PAYMENTS_ENABLED: 'false', RAZORPAY_KEY_ID: 'rzp_test_leak123' },
    { PAYMENTS_ENABLED: 'true', PAYMENT_PROVIDER: 'mock' },
    { PAYMENTS_ENABLED: 'true', PAYMENT_PROVIDER: 'razorpay-test', RAZORPAY_KEY_ID: 'rzp_test_123', RAZORPAY_KEY_SECRET: 'sec1', RAZORPAY_WEBHOOK_SECRET: 'sec2' },
    { PAYMENTS_ENABLED: 'true', PAYMENT_PROVIDER: 'razorpay', RAZORPAY_KEY_ID: 'rzp_live_123', RAZORPAY_KEY_SECRET: 'dup_secret', RAZORPAY_WEBHOOK_SECRET: 'dup_secret' },
  ]) {
    assert.throws(() => validateEnvironment({ ...prodBase, ...badProd }));
  }

  const validLiveProd = validateEnvironment({
    ...prodBase,
    PAYMENTS_ENABLED: 'true',
    PAYMENT_PROVIDER: 'razorpay',
    RAZORPAY_KEY_ID: 'rzp_live_valid123',
    RAZORPAY_KEY_SECRET: 'live_api_secret_123',
    RAZORPAY_WEBHOOK_SECRET: 'live_webhook_secret_456',
  });
  assert.equal(validLiveProd.NODE_ENV, 'production');

  assert.throws(() => validateEnvironment({ ...valid, RAZORPAY_KEY_ID: 'rzp_live_devleak' }));
  assert.throws(() =>
    validateEnvironment({
      ...valid,
      PAYMENTS_ENABLED: 'true',
      PAYMENT_PROVIDER: 'razorpay',
      RAZORPAY_KEY_ID: 'rzp_test_123',
      RAZORPAY_KEY_SECRET: 'sec1',
      RAZORPAY_WEBHOOK_SECRET: 'sec2',
    }),
  );
});
