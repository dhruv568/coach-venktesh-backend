import type { ConfigService } from '@nestjs/config';

export type RazorpayProviderMode = 'disabled' | 'mock' | 'sandbox' | 'live' | 'invalid';
export type RazorpayKeyPrefix = 'rzp_test_' | 'rzp_live_' | 'invalid' | 'none';
export type RazorpayHealthStatus = 'Healthy' | 'Degraded' | 'Not Configured';

export interface RazorpayConfigValues {
  nodeEnv: string;
  enabled: boolean;
  provider: string;
  keyId: string;
  keySecret: string;
  webhookSecret: string;
}

export interface RazorpayConfigInspection {
  enabled: boolean;
  environment: 'development' | 'test' | 'production';
  mode: RazorpayProviderMode;
  provider: string;
  keyIdConfigured: boolean;
  keyIdValidFormat: boolean;
  keyIdPrefix: RazorpayKeyPrefix;
  keySecretConfigured: boolean;
  webhookSecretConfigured: boolean;
  distinctSecrets: boolean;
  liveExecutionAllowed: boolean;
  status: RazorpayHealthStatus;
  issues: string[];
  summary: string;
}

type ConfigSource = ConfigService | NodeJS.ProcessEnv;

function isConfigService(source: ConfigSource): source is ConfigService {
  return typeof (source as ConfigService).get === 'function';
}

function readValue(source: ConfigSource, key: string): string {
  if (isConfigService(source)) {
    const val = source.get<string>(key) ?? process.env[key];
    return typeof val === 'string' ? val.trim() : '';
  }
  const val = source[key];
  return typeof val === 'string' ? val.trim() : '';
}

export function classifyRazorpayKeyPrefix(keyId: string): RazorpayKeyPrefix {
  if (!keyId) return 'none';
  if (/^rzp_test_[A-Za-z0-9]+$/.test(keyId)) return 'rzp_test_';
  if (/^rzp_live_[A-Za-z0-9]+$/.test(keyId)) return 'rzp_live_';
  return 'invalid';
}

export function normalizePaymentProviderName(raw: string): string {
  const lower = raw.trim().toLowerCase();
  if (lower === 'razorpay-live') return 'razorpay';
  return lower;
}

export function readRazorpayConfig(source: ConfigSource): RazorpayConfigValues {
  const nodeEnvRaw = readValue(source, 'NODE_ENV') || 'development';
  return {
    nodeEnv: nodeEnvRaw,
    enabled: readValue(source, 'PAYMENTS_ENABLED') === 'true',
    provider: normalizePaymentProviderName(readValue(source, 'PAYMENT_PROVIDER')),
    keyId: readValue(source, 'RAZORPAY_KEY_ID'),
    keySecret: readValue(source, 'RAZORPAY_KEY_SECRET'),
    webhookSecret: readValue(source, 'RAZORPAY_WEBHOOK_SECRET'),
  };
}

export function inspectRazorpayConfiguration(source: ConfigSource): RazorpayConfigInspection {
  const values = readRazorpayConfig(source);
  const environment: 'development' | 'test' | 'production' =
    values.nodeEnv === 'production'
      ? 'production'
      : values.nodeEnv === 'test'
        ? 'test'
        : 'development';
  const isProd = environment === 'production';

  const keyIdPrefix = classifyRazorpayKeyPrefix(values.keyId);
  const keyIdConfigured = Boolean(values.keyId);
  const keySecretConfigured = Boolean(values.keySecret);
  const webhookSecretConfigured = Boolean(values.webhookSecret);
  const distinctSecrets =
    keySecretConfigured &&
    webhookSecretConfigured &&
    values.keySecret !== values.webhookSecret &&
    values.keyId !== values.keySecret &&
    values.keyId !== values.webhookSecret;

  const expectedPrefix: RazorpayKeyPrefix = isProd ? 'rzp_live_' : 'rzp_test_';
  const keyIdValidFormat = keyIdPrefix === expectedPrefix;
  const anyCredentialsPresent = keyIdConfigured || keySecretConfigured || webhookSecretConfigured;

  const issues: string[] = [];
  let mode: RazorpayProviderMode = 'disabled';

  if (isProd) {
    if (keyIdPrefix === 'rzp_test_') {
      issues.push('Test Razorpay key prefix is prohibited in production.');
    }
    if (values.provider === 'mock' || values.provider === 'razorpay-test') {
      mode = 'invalid';
      issues.push('Mock and sandbox payment providers are prohibited in production.');
    } else if (values.provider === 'razorpay') {
      mode = 'live';
    } else if (values.provider) {
      mode = 'invalid';
      issues.push('Unsupported payment provider configured for production.');
    } else if (anyCredentialsPresent) {
      mode = 'live';
      issues.push('PAYMENT_PROVIDER must be set to razorpay for production activation.');
    }
  } else {
    if (keyIdPrefix === 'rzp_live_') {
      issues.push('Live Razorpay key prefix is prohibited outside production.');
    }
    if (values.provider === 'razorpay') {
      mode = 'invalid';
      issues.push('Live Razorpay provider is prohibited outside production.');
    } else if (values.provider === 'mock') {
      mode = 'mock';
    } else if (values.provider === 'razorpay-test') {
      mode = 'sandbox';
    } else if (values.provider) {
      mode = 'invalid';
      issues.push('Unsupported payment provider configured.');
    } else if (anyCredentialsPresent) {
      mode = 'sandbox';
      issues.push('PAYMENT_PROVIDER must be set to razorpay-test for sandbox activation.');
    }
  }

  if (!values.enabled && !anyCredentialsPresent && issues.length === 0) {
    return {
      enabled: false,
      environment,
      mode: 'disabled',
      provider: values.provider || 'none',
      keyIdConfigured: false,
      keyIdValidFormat: false,
      keyIdPrefix: 'none',
      keySecretConfigured: false,
      webhookSecretConfigured: false,
      distinctSecrets: false,
      liveExecutionAllowed: false,
      status: 'Not Configured',
      issues: ['Payments are disabled (PAYMENTS_ENABLED=false) and Razorpay keys are not configured.'],
      summary: isProd
        ? 'Live payments are disabled and Razorpay keys are not configured.'
        : 'Payments are disabled and Razorpay keys are not configured.',
    };
  }

  if (mode === 'sandbox' || mode === 'live' || anyCredentialsPresent) {
    if (!keyIdConfigured) {
      issues.push('Razorpay key ID is missing.');
    } else if (!keyIdValidFormat) {
      issues.push(
        isProd
          ? 'Razorpay key ID must use the live rzp_live_ prefix in production.'
          : 'Razorpay key ID must use the test rzp_test_ prefix in non-production environments.',
      );
    }
    if (!keySecretConfigured) {
      issues.push('Razorpay API key secret is missing.');
    }
    if (!webhookSecretConfigured) {
      issues.push('Razorpay webhook secret is missing.');
    }
    if (keySecretConfigured && webhookSecretConfigured && !distinctSecrets) {
      issues.push('Razorpay API key secret and webhook secret must be distinct values.');
    }
  }

  if (values.enabled && mode === 'disabled') {
    issues.push('PAYMENTS_ENABLED is true, but no valid PAYMENT_PROVIDER is configured.');
  }

  if (!values.enabled) {
    issues.push('PAYMENTS_ENABLED is false; payment execution remains locked until owner activation.');
  }

  const credentialsReady =
    (mode === 'sandbox' || mode === 'live') &&
    keyIdConfigured &&
    keyIdValidFormat &&
    keySecretConfigured &&
    webhookSecretConfigured &&
    distinctSecrets &&
    issues.filter((i) => !i.includes('PAYMENTS_ENABLED is false')).length === 0;

  const liveExecutionAllowed = values.enabled && credentialsReady;

  let status: RazorpayHealthStatus = 'Degraded';
  let summary = issues[0] ?? 'Razorpay configuration incomplete.';

  if (liveExecutionAllowed) {
    status = 'Healthy';
    summary =
      mode === 'live'
        ? 'Razorpay production gateway is configured and active.'
        : 'Razorpay sandbox test mode is configured.';
  } else if (values.enabled && mode === 'mock' && issues.length === 0) {
    status = 'Degraded';
    summary = 'Local mock payment provider is active (checkout verification disabled).';
  } else if (!values.enabled && credentialsReady) {
    status = 'Degraded';
    summary =
      mode === 'live'
        ? 'Production Razorpay credentials validated; PAYMENTS_ENABLED=false keeps live transactions locked.'
        : 'Sandbox Razorpay credentials validated; PAYMENTS_ENABLED=false keeps payments locked.';
  }

  return {
    enabled: values.enabled,
    environment,
    mode,
    provider: values.provider || 'none',
    keyIdConfigured,
    keyIdValidFormat,
    keyIdPrefix,
    keySecretConfigured,
    webhookSecretConfigured,
    distinctSecrets,
    liveExecutionAllowed,
    status,
    issues,
    summary,
  };
}
