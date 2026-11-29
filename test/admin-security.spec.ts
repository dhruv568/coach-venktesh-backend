import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { firebaseTestConfig } from './firebase-config-fixture.js';
import {
  ADMIN_PERMISSIONS,
  maskEmail,
  maskPhone,
  ROLE_PERMISSION_CEILING,
} from '../src/auth/permissions.js';
import { sanitizeAuditValue } from '../src/admin/audit.service.js';
import { compareSemver } from '../src/remote-config/remote-config.dto.js';
import { IntegrationsHealthService } from '../src/admin/integrations-health.service.js';

test('role permission ceilings enforce least privilege and block USER access', () => {
  assert.equal(ROLE_PERMISSION_CEILING.USER.size, 0);
  assert.equal(ROLE_PERMISSION_CEILING.ADMIN.has('users:manage_roles'), false);
  assert.equal(ROLE_PERMISSION_CEILING.ADMIN.has('remote_config:publish'), false);
  assert.equal(ROLE_PERMISSION_CEILING.ADMIN.has('troubleshooting:repair'), false);
  assert.equal(ROLE_PERMISSION_CEILING.ADMIN.has('audit_logs:read'), false);
  assert.equal(ROLE_PERMISSION_CEILING.ADMIN.has('courses:write'), true);
  assert.equal(ROLE_PERMISSION_CEILING.SUPER_ADMIN.size, ADMIN_PERMISSIONS.length);
});

test('masking and audit sanitization protect PII and redact credentials', () => {
  assert.equal(maskPhone('+919876543210'), '+91•••••3210');
  assert.equal(maskEmail('venktesh@example.com'), 'v***@example.com');
  const sanitized = sanitizeAuditValue({
    name: 'Test',
    token: 'raw-secret-token',
    apiKey: 'rzp_secret_123',
    nested: { otp: '123456', safeFlag: true },
  }) as Record<string, unknown>;
  assert.equal(sanitized['token'], '[REDACTED]');
  assert.equal(sanitized['apiKey'], '[REDACTED]');
  assert.equal((sanitized['nested'] as Record<string, unknown>)['otp'], '[REDACTED]');
  assert.equal((sanitized['nested'] as Record<string, unknown>)['safeFlag'], true);
});

test('compareSemver accurately orders semantic versions', () => {
  assert.equal(compareSemver('1.0.0', '1.0.0'), 0);
  assert.equal(compareSemver('1.2.0', '1.1.9'), 1);
  assert.equal(compareSemver('1.0.4', '1.1.0'), -1);
});

test('IntegrationsHealthService reports Not Configured or Degraded without leaking secrets', () => {
  const secretMarker = 'SECRET_SHOULD_NEVER_APPEAR';
  const service = new IntegrationsHealthService(
    firebaseTestConfig({
      NODE_ENV: 'test',
      PAYMENTS_ENABLED: 'false',
      MUX_TOKEN_ID: secretMarker,
    }),
  );
  const items = service.getIntegrationsHealth();
  assert.equal(items.find((i) => i.key === 'razorpay')?.status, 'Not Configured');
  assert.equal(items.find((i) => i.key === 'mux')?.status, 'Degraded');
  assert.equal(items.find((i) => i.key === 'firebase')?.status, 'Not Configured');
  assert.equal(items.find((i) => i.key === 'zoom')?.status, 'Not Configured');
  assert.doesNotMatch(JSON.stringify(items), new RegExp(secretMarker));
});

test('IntegrationsHealthService reports Razorpay sandbox and locked production safely without exposing secrets', () => {
  const lockedProd = new IntegrationsHealthService(
    firebaseTestConfig({
      NODE_ENV: 'production',
      PAYMENTS_ENABLED: 'false',
      PAYMENT_PROVIDER: 'razorpay',
      RAZORPAY_KEY_ID: 'rzp_live_hidden123',
      RAZORPAY_KEY_SECRET: 'SECRET_SHOULD_NOT_APPEAR_1',
      RAZORPAY_WEBHOOK_SECRET: 'SECRET_SHOULD_NOT_APPEAR_2',
    }),
  );
  const prodLockedItem = lockedProd.getIntegrationsHealth().find((i) => i.key === 'razorpay');
  assert.equal(prodLockedItem?.status, 'Degraded');
  assert.equal(prodLockedItem?.configured, false);
  assert.doesNotMatch(JSON.stringify(prodLockedItem), /SECRET_SHOULD_NOT_APPEAR|rzp_live_hidden123|RAZORPAY_KEY_SECRET/);

  const sandboxReady = new IntegrationsHealthService(
    firebaseTestConfig({
      NODE_ENV: 'development',
      PAYMENTS_ENABLED: 'true',
      PAYMENT_PROVIDER: 'razorpay-test',
      RAZORPAY_KEY_ID: 'rzp_test_sandbox123',
      RAZORPAY_KEY_SECRET: 'SECRET_SHOULD_NOT_APPEAR_3',
      RAZORPAY_WEBHOOK_SECRET: 'SECRET_SHOULD_NOT_APPEAR_4',
    }),
  );
  const sandboxItem = sandboxReady.getIntegrationsHealth().find((i) => i.key === 'razorpay');
  assert.equal(sandboxItem?.status, 'Healthy');
  assert.equal(sandboxItem?.configured, true);
  assert.doesNotMatch(JSON.stringify(sandboxItem), /SECRET_SHOULD_NOT_APPEAR|rzp_test_sandbox123|RAZORPAY_KEY_SECRET/);
});
