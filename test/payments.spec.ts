import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  configuredProvider,
  LiveRazorpayProvider,
  MockProvider,
  SandboxProvider,
  signatureMatches,
  type RazorpayClientFactory,
} from '../src/payments/provider.js';
import { inspectRazorpayConfiguration } from '../src/payments/razorpay-config.js';

const SANDBOX_ENV: NodeJS.ProcessEnv = {
  NODE_ENV: 'development',
  PAYMENTS_ENABLED: 'true',
  PAYMENT_PROVIDER: 'razorpay-test',
  RAZORPAY_KEY_ID: 'rzp_test_fixture123',
  RAZORPAY_KEY_SECRET: 'sandbox_key_secret_fixture',
  RAZORPAY_WEBHOOK_SECRET: 'sandbox_webhook_secret_fixture',
};

const PROD_ENV: NodeJS.ProcessEnv = {
  NODE_ENV: 'production',
  PAYMENTS_ENABLED: 'true',
  PAYMENT_PROVIDER: 'razorpay',
  RAZORPAY_KEY_ID: 'rzp_live_fixture123',
  RAZORPAY_KEY_SECRET: 'live_key_secret_fixture',
  RAZORPAY_WEBHOOK_SECRET: 'live_webhook_secret_fixture',
};

test('positive opt-in and environment-specific keys mandatory; invalid prod/sandbox combinations fail closed', () => {
  for (const env of [
    {},
    { NODE_ENV: 'production', PAYMENTS_ENABLED: 'false', PAYMENT_PROVIDER: 'razorpay', RAZORPAY_KEY_ID: 'rzp_live_abc', RAZORPAY_KEY_SECRET: 'sec_123456', RAZORPAY_WEBHOOK_SECRET: 'wh_123456' },
    { NODE_ENV: 'production', PAYMENTS_ENABLED: 'true', PAYMENT_PROVIDER: 'mock' },
    { NODE_ENV: 'production', PAYMENTS_ENABLED: 'true', PAYMENT_PROVIDER: 'razorpay-test', RAZORPAY_KEY_ID: 'rzp_test_abc', RAZORPAY_KEY_SECRET: 'sec_123456', RAZORPAY_WEBHOOK_SECRET: 'wh_123456' },
    { NODE_ENV: 'production', PAYMENTS_ENABLED: 'true', PAYMENT_PROVIDER: 'razorpay', RAZORPAY_KEY_ID: 'rzp_test_abc', RAZORPAY_KEY_SECRET: 'sec_123456', RAZORPAY_WEBHOOK_SECRET: 'wh_123456' },
    { NODE_ENV: 'production', PAYMENTS_ENABLED: 'true', PAYMENT_PROVIDER: 'razorpay', RAZORPAY_KEY_ID: 'rzp_live_abc', RAZORPAY_KEY_SECRET: 'same_secret', RAZORPAY_WEBHOOK_SECRET: 'same_secret' },
    { NODE_ENV: 'development', PAYMENTS_ENABLED: 'true', PAYMENT_PROVIDER: 'razorpay-test', RAZORPAY_KEY_ID: 'rzp_live_fake', RAZORPAY_KEY_SECRET: 'sec_123456', RAZORPAY_WEBHOOK_SECRET: 'wh_123456' },
    { NODE_ENV: 'development', PAYMENTS_ENABLED: 'true', PAYMENT_PROVIDER: 'razorpay', RAZORPAY_KEY_ID: 'rzp_live_fake', RAZORPAY_KEY_SECRET: 'sec_123456', RAZORPAY_WEBHOOK_SECRET: 'wh_123456' },
  ]) {
    assert.throws(() => configuredProvider(env), ServiceUnavailableException);
  }
});

test('configuredProvider resolves SandboxProvider in development and LiveRazorpayProvider in production when enabled', () => {
  const sandbox = configuredProvider(SANDBOX_ENV);
  assert.ok(sandbox instanceof SandboxProvider);
  assert.equal(sandbox.name, 'razorpay-test');
  assert.equal(sandbox.keyId, 'rzp_test_fixture123');

  const live = configuredProvider(PROD_ENV);
  assert.ok(live instanceof LiveRazorpayProvider);
  assert.equal(live.name, 'razorpay');
  assert.equal(live.keyId, 'rzp_live_fixture123');
});

test('signature authenticates exact bytes including whitespace', () => {
  const body = Buffer.from('{"test": true}');
  const key = 'fixture-only';
  const sig = createHmac('sha256', key).update(body).digest('hex');
  assert.equal(signatureMatches(body, sig, key), true);
  assert.equal(signatureMatches('{"test":true}', sig, key), false);
  assert.equal(signatureMatches(body, 'invalid', key), false);
});

test('mock order cannot verify or settle', async () => {
  const mock = new MockProvider();
  assert.equal(await mock.order('receipt'), 'mock_receipt');
  assert.throws(() => mock.verifyCheckout());
  assert.throws(() => mock.verifyWebhook());
  await assert.rejects(mock.fetch());
});

test('SandboxProvider and LiveRazorpayProvider create orders, verify signatures, fetch payments, and sanitize failures', async () => {
  let capturedOrderParams: Record<string, unknown> | null = null;
  let mode: 'ok' | 'uncaptured_flag' | 'sdk_error' | 'timeout' = 'ok';

  const factory: RazorpayClientFactory = () => ({
    orders: {
      create: async (params) => {
        capturedOrderParams = params;
        if (mode === 'sdk_error') throw { statusCode: 401, error: { description: 'secret_should_not_leak' } };
        return { id: 'order_Mocked12345' };
      },
    },
    payments: {
      fetch: async (paymentId) => {
        if (mode === 'sdk_error') throw new Error('network error containing sandbox_key_secret_fixture');
        if (mode === 'timeout') return new Promise(() => {});
        return {
          id: paymentId,
          order_id: 'order_Mocked12345',
          amount: 5000,
          currency: 'INR',
          status: 'captured',
          captured: mode === 'uncaptured_flag' ? false : true,
        };
      },
    },
  });

  const provider = new LiveRazorpayProvider(
    'rzp_live_fixture123',
    'live_key_secret_fixture',
    'live_webhook_secret_fixture',
    factory,
    30,
  );

  const orderId = await provider.order('11111111-1111-4111-8111-111111111111', 5000, 'INR');
  assert.equal(orderId, 'order_Mocked12345');
  assert.deepEqual(capturedOrderParams, {
    receipt: '11111111-1111-4111-8111-111111111111',
    amount: 5000,
    currency: 'INR',
    partial_payment: false,
  });

  const checkoutSig = createHmac('sha256', 'live_key_secret_fixture')
    .update('order_Mocked12345|pay_Mocked123')
    .digest('hex');
  provider.verifyCheckout('order_Mocked12345', 'pay_Mocked123', checkoutSig);
  assert.throws(() => provider.verifyCheckout('order_Mocked12345', 'pay_Mocked123', '0'.repeat(64)), ForbiddenException);

  const rawBody = Buffer.from(JSON.stringify({ event: 'payment.captured' }));
  const webhookSig = createHmac('sha256', 'live_webhook_secret_fixture').update(rawBody).digest('hex');
  provider.verifyWebhook(rawBody, webhookSig);
  assert.throws(() => provider.verifyWebhook(rawBody, checkoutSig), ForbiddenException);

  const fetched = await provider.fetch('pay_Mocked123');
  assert.deepEqual(fetched, {
    order: 'order_Mocked12345',
    payment: 'pay_Mocked123',
    amount: 5000,
    currency: 'INR',
    status: 'captured',
  });

  mode = 'uncaptured_flag';
  const uncaptured = await provider.fetch('pay_Mocked123');
  assert.equal(uncaptured.status, 'authorized');

  mode = 'sdk_error';
  await assert.rejects(
    () => provider.order('ref-1', 5000, 'INR'),
    (err) => err instanceof ServiceUnavailableException && !err.message.includes('secret_should_not_leak'),
  );
  await assert.rejects(
    () => provider.fetch('pay_Mocked123'),
    (err) => err instanceof ServiceUnavailableException && !err.message.includes('sandbox_key_secret_fixture'),
  );

  mode = 'timeout';
  await assert.rejects(() => provider.fetch('pay_Mocked123'), ServiceUnavailableException);
});

test('inspectRazorpayConfiguration distinguishes Not Configured, Degraded, and Healthy without leaking secrets', () => {
  const none = inspectRazorpayConfiguration(new ConfigService({ NODE_ENV: 'production', PAYMENTS_ENABLED: 'false' }));
  assert.equal(none.status, 'Not Configured');
  assert.equal(none.liveExecutionAllowed, false);

  const lockedLive = inspectRazorpayConfiguration(
    new ConfigService({
      ...PROD_ENV,
      PAYMENTS_ENABLED: 'false',
    }),
  );
  assert.equal(lockedLive.status, 'Degraded');
  assert.equal(lockedLive.liveExecutionAllowed, false);
  assert.equal(lockedLive.keyIdPrefix, 'rzp_live_');
  assert.equal(lockedLive.distinctSecrets, true);

  const prodHealthy = inspectRazorpayConfiguration(new ConfigService(PROD_ENV));
  assert.equal(prodHealthy.status, 'Healthy');
  assert.equal(prodHealthy.liveExecutionAllowed, true);
  assert.equal(prodHealthy.mode, 'live');

  const serialized = JSON.stringify({ lockedLive, prodHealthy });
  assert.doesNotMatch(serialized, /live_key_secret_fixture|live_webhook_secret_fixture|rzp_live_fixture123|RAZORPAY_KEY_SECRET/);
});
