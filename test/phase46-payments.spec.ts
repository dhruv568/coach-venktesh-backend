import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateEnvironment } from '../src/config/environment.js';
import {
  inspectDistributionConfiguration,
  normalizeDistributionChannel,
} from '../src/payments/distribution-config.js';
import {
  computeOrderPaymentStatus,
  isOrderReservationExpired,
  processedRefundMinor,
} from '../src/payments/payment-status.js';

const baseEnv = {
  NODE_ENV: 'test',
  PORT: '3000',
  DATABASE_URL: 'postgresql://test_role:fixture_only@127.0.0.1:5432/fixture_test',
  CORS_ALLOWED_ORIGINS: '',
  PAYMENT_PROVIDER: 'razorpay-test',
  PAYMENTS_ENABLED: 'true',
  RAZORPAY_KEY_ID: 'rzp_test_unitPhase461234',
  RAZORPAY_KEY_SECRET: 'unit_test_secret_1234',
  RAZORPAY_WEBHOOK_SECRET: 'unit_test_webhook_1234',
};

test('distribution configuration normalizes aliases and governs digital Razorpay checkout policy', () => {
  assert.equal(normalizeDistributionChannel(''), 'direct_apk');
  assert.equal(normalizeDistributionChannel('Direct-APK'), 'direct_apk');
  assert.equal(normalizeDistributionChannel('android_play'), 'google_play');
  assert.equal(normalizeDistributionChannel('iOS'), 'app_store');

  const direct = inspectDistributionConfiguration(baseEnv);
  assert.equal(direct.valid, true);
  assert.equal(direct.channel, 'direct_apk');
  assert.equal(direct.directApkAllowed, true);
  assert.equal(direct.storeBillingEnabled, false);
  assert.equal(direct.razorpayDigitalCheckoutAllowed, true);
  assert.deepEqual(direct.allowedRazorpayPurposes, ['BOOKING', 'COURSE', 'LIVE_SESSION']);

  for (const storeChannel of ['google_play', 'app_store'] as const) {
    const storeCfg = inspectDistributionConfiguration({
      ...baseEnv,
      DISTRIBUTION_CHANNEL: storeChannel,
      STORE_BILLING_ENABLED: 'false',
    });
    assert.equal(storeCfg.valid, true);
    assert.equal(storeCfg.channel, storeChannel);
    assert.equal(storeCfg.directApkAllowed, false);
    assert.equal(storeCfg.razorpayDigitalCheckoutAllowed, false);
    assert.deepEqual(storeCfg.allowedRazorpayPurposes, ['BOOKING']);
    assert.ok(storeCfg.issues.some((issue) => issue.includes(storeChannel)));
  }

  const multi = inspectDistributionConfiguration({
    ...baseEnv,
    DISTRIBUTION_CHANNEL: 'multi',
    STORE_BILLING_ENABLED: 'false',
  });
  assert.equal(multi.valid, true);
  assert.equal(multi.directApkAllowed, true);
  assert.equal(multi.storeBillingChannelAllowed, true);
  assert.equal(multi.razorpayDigitalCheckoutAllowed, true);
  assert.deepEqual(multi.allowedRazorpayPurposes, ['BOOKING', 'COURSE', 'LIVE_SESSION']);

  const invalid = inspectDistributionConfiguration({
    ...baseEnv,
    DISTRIBUTION_CHANNEL: 'third_party_unknown',
  });
  assert.equal(invalid.valid, false);
  assert.equal(invalid.directApkAllowed, false);
  assert.equal(invalid.razorpayDigitalCheckoutAllowed, false);
});

test('validateEnvironment accepts valid distribution settings and rejects invalid channels', () => {
  for (const channel of ['direct_apk', 'google_play', 'app_store', 'multi']) {
    assert.doesNotThrow(() =>
      validateEnvironment({
        ...baseEnv,
        DISTRIBUTION_CHANNEL: channel,
        STORE_BILLING_ENABLED: 'false',
        RECEIPT_TAX_INFORMATION: 'Exempted test footer',
      }),
    );
  }

  assert.throws(() =>
    validateEnvironment({
      ...baseEnv,
      DISTRIBUTION_CHANNEL: 'unsupported_store',
    }),
  );
  assert.equal(
    inspectDistributionConfiguration({
      ...baseEnv,
      STORE_BILLING_ENABLED: 'maybe',
    }).storeBillingEnabled,
    false,
  );
});

test('computeOrderPaymentStatus accurately derives pending, expired, cancelled, failed, captured, partial refund, and full refund states', () => {
  const now = new Date('2026-12-02T12:00:00.000Z');
  const future = new Date('2026-12-02T12:15:00.000Z');
  const past = new Date('2026-12-02T11:45:00.000Z');

  assert.equal(
    computeOrderPaymentStatus(
      {
        status: 'PENDING',
        amountMinor: 199900,
        expiresAt: future,
        reservation: { status: 'RESERVED', expiresAt: future },
      },
      now,
    ),
    'PENDING',
  );

  assert.equal(
    isOrderReservationExpired(
      {
        status: 'PENDING',
        amountMinor: 199900,
        reservation: { status: 'RESERVED', expiresAt: past },
      },
      now,
    ),
    true,
  );
  assert.equal(
    computeOrderPaymentStatus(
      {
        status: 'PENDING',
        amountMinor: 199900,
        reservation: { status: 'RESERVED', expiresAt: past },
      },
      now,
    ),
    'EXPIRED',
  );

  assert.equal(
    computeOrderPaymentStatus(
      {
        status: 'PENDING',
        amountMinor: 199900,
        expiresAt: past,
      },
      now,
    ),
    'EXPIRED',
  );

  assert.equal(
    computeOrderPaymentStatus(
      {
        status: 'FAILED',
        amountMinor: 199900,
        cancelledAt: now,
      },
      now,
    ),
    'CANCELLED',
  );

  assert.equal(
    computeOrderPaymentStatus(
      {
        status: 'FAILED',
        amountMinor: 199900,
      },
      now,
    ),
    'FAILED',
  );

  assert.equal(
    computeOrderPaymentStatus(
      {
        status: 'CAPTURED',
        amountMinor: 199900,
        transactions: [{ refunds: [{ status: 'REQUESTED', amountMinor: 199900 }] }],
      },
      now,
    ),
    'CAPTURED',
  );

  assert.equal(
    processedRefundMinor({
      status: 'CAPTURED',
      amountMinor: 199900,
      transactions: [
        {
          refunds: [
            { status: 'FAILED', amountMinor: 199900 },
            { status: 'PROCESSED', amountMinor: 50000 },
          ],
        },
      ],
    }),
    50000,
  );

  assert.equal(
    computeOrderPaymentStatus(
      {
        status: 'CAPTURED',
        amountMinor: 199900,
        transactions: [{ refunds: [{ status: 'PROCESSED', amountMinor: 50000 }] }],
      },
      now,
    ),
    'PARTIALLY_REFUNDED',
  );

  assert.equal(
    computeOrderPaymentStatus(
      {
        status: 'CAPTURED',
        amountMinor: 199900,
        transactions: [{ refunds: [{ status: 'PROCESSED', amountMinor: 199900 }] }],
      },
      now,
    ),
    'REFUNDED',
  );

  assert.equal(
    computeOrderPaymentStatus(
      {
        status: 'RECONCILIATION_REQUIRED',
        amountMinor: 199900,
      },
      now,
    ),
    'RECONCILIATION_REQUIRED',
  );
});
