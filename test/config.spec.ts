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
  for (const change of [ { NODE_ENV: 'unknown' }, { NODE_ENV: undefined }, { PORT: '0' }, { PORT: '65536' }, { PORT: '3000oops' }, { DATABASE_URL: '' }, { DATABASE_URL: 'https://host/db' }, { DATABASE_URL: 'postgresql://host/db' }, { CORS_ALLOWED_ORIGINS: '*' }, { CORS_ALLOWED_ORIGINS: 'https://example.test/path' }, { BIND_HOST: 'public-host' } ]) {
    assert.throws(() => validateEnvironment({ ...valid, ...change }));
  }
  assert.throws(() => validateEnvironment({ ...valid, DATABASE_URL: 'SECRET_MARKER' }), error => error instanceof Error && !error.message.includes('SECRET_MARKER'));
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
