import { plainToInstance } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Max, Min, validateSync } from 'class-validator';
import { classifyRazorpayKeyPrefix, normalizePaymentProviderName } from '../payments/razorpay-config.js';
import {
  isSupportedBackendDistributionMode,
  normalizeDistributionChannel,
} from '../payments/distribution-config.js';

class Environment {
  @IsIn(['development', 'test', 'production'])
  NODE_ENV!: 'development' | 'test' | 'production';

  @IsInt() @Min(1) @Max(65535)
  PORT!: number;

  @IsString()
  DATABASE_URL!: string;

  @IsOptional() @IsInt() @Min(1) @Max(50)
  DATABASE_POOL_MAX?: number;

  @IsOptional() @IsInt() @Min(1000) @Max(30000)
  DATABASE_CONNECTION_TIMEOUT_MS?: number;

  @IsOptional() @IsInt() @Min(1000) @Max(60000)
  DATABASE_QUERY_TIMEOUT_MS?: number;

  @IsOptional() @IsInt() @Min(1000) @Max(60000)
  DATABASE_IDLE_TIMEOUT_MS?: number;

  @IsString()
  CORS_ALLOWED_ORIGINS!: string;

  @IsIn(['127.0.0.1', '0.0.0.0', '::1'])
  BIND_HOST!: string;
}

function parseOptionalInt(value: unknown): unknown {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  return value;
}

function validatePaymentSettings(input: Record<string, unknown>, nodeEnv: 'development' | 'test' | 'production'): void {
  const rawEnabled = typeof input['PAYMENTS_ENABLED'] === 'string' ? input['PAYMENTS_ENABLED'].trim() : '';
  if (rawEnabled && !['true', 'false'].includes(rawEnabled)) {
    throw new Error('PAYMENTS_ENABLED must be true or false');
  }
  const enabled = rawEnabled === 'true';
  const rawProvider = typeof input['PAYMENT_PROVIDER'] === 'string' ? input['PAYMENT_PROVIDER'].trim() : '';
  const provider = normalizePaymentProviderName(rawProvider);
  const keyId = typeof input['RAZORPAY_KEY_ID'] === 'string' ? input['RAZORPAY_KEY_ID'].trim() : '';
  const keySecret = typeof input['RAZORPAY_KEY_SECRET'] === 'string' ? input['RAZORPAY_KEY_SECRET'].trim() : '';
  const webhookSecret = typeof input['RAZORPAY_WEBHOOK_SECRET'] === 'string' ? input['RAZORPAY_WEBHOOK_SECRET'].trim() : '';
  const keyPrefix = classifyRazorpayKeyPrefix(keyId);

  if (nodeEnv === 'production') {
    if (keyPrefix === 'rzp_test_') {
      throw new Error('Test payment key prefix is not allowed in production');
    }
    if (enabled) {
      if (provider !== 'razorpay') {
        throw new Error('Production payments require PAYMENT_PROVIDER=razorpay');
      }
      if (keyPrefix !== 'rzp_live_') {
        throw new Error('Production payments require a valid live Razorpay key ID');
      }
      if (!keySecret || !webhookSecret || keySecret === webhookSecret || keyId === keySecret || keyId === webhookSecret) {
        throw new Error('Production payments require distinct Razorpay API and webhook secrets');
      }
    }
  } else {
    if (keyPrefix === 'rzp_live_') {
      throw new Error('Live payment key prefix is not allowed outside production');
    }
    if (enabled) {
      if (!['mock', 'razorpay-test'].includes(provider)) {
        throw new Error('Non-production payments require PAYMENT_PROVIDER=mock or razorpay-test');
      }
      if (provider === 'razorpay-test') {
        if (keyPrefix !== 'rzp_test_' || !keySecret || !webhookSecret) {
          throw new Error('Sandbox payments require a test Razorpay key ID, secret, and webhook secret');
        }
      }
    }
  }
  const rawDistribution =
    typeof input['DISTRIBUTION_CHANNEL'] === 'string' ? input['DISTRIBUTION_CHANNEL'].trim() : '';
  if (rawDistribution) {
    const normalizedDistribution = normalizeDistributionChannel(rawDistribution);
    if (!isSupportedBackendDistributionMode(normalizedDistribution)) {
      throw new Error('DISTRIBUTION_CHANNEL must be one of direct_apk, google_play, app_store, or multi');
    }
  }
}

export function validateEnvironment(input: Record<string, unknown>): Environment {
  const env = plainToInstance(Environment, {
    NODE_ENV: input['NODE_ENV'],
    PORT: typeof input['PORT'] === 'string' && /^\d+$/.test(input['PORT']) ? Number(input['PORT']) : input['PORT'],
    DATABASE_URL: input['DATABASE_URL'],
    DATABASE_POOL_MAX: parseOptionalInt(input['DATABASE_POOL_MAX']),
    DATABASE_CONNECTION_TIMEOUT_MS: parseOptionalInt(input['DATABASE_CONNECTION_TIMEOUT_MS']),
    DATABASE_QUERY_TIMEOUT_MS: parseOptionalInt(input['DATABASE_QUERY_TIMEOUT_MS']),
    DATABASE_IDLE_TIMEOUT_MS: parseOptionalInt(input['DATABASE_IDLE_TIMEOUT_MS']),
    CORS_ALLOWED_ORIGINS: input['CORS_ALLOWED_ORIGINS'] ?? '',
    BIND_HOST: input['BIND_HOST'] ?? '127.0.0.1',
  });
  const errors = validateSync(env, { validationError: { target: false, value: false } });
  if (errors.length) throw new Error(`Invalid configuration keys: ${errors.map(e => e.property).join(', ')}`);
  let db: URL;
  try { db = new URL(env.DATABASE_URL); } catch { throw new Error('DATABASE_URL must be a valid PostgreSQL URL'); }
  if (!['postgres:', 'postgresql:'].includes(db.protocol) || !db.hostname || !db.username || !db.password || db.pathname.length < 2 || db.hash) {
    throw new Error('DATABASE_URL requires PostgreSQL host, database and role credentials');
  }
  const origins = allowedOrigins(env.CORS_ALLOWED_ORIGINS);
  for (const origin of origins) {
    let parsed: URL;
    try { parsed = new URL(origin); } catch { throw new Error('CORS_ALLOWED_ORIGINS must contain exact HTTP(S) origins'); }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== origin || origin.includes('*')) {
      throw new Error('CORS_ALLOWED_ORIGINS must contain exact HTTP(S) origins');
    }
    if (env.NODE_ENV === 'production' && parsed.protocol !== 'https:') throw new Error('Production CORS origins require HTTPS');
  }
  if (env.NODE_ENV === 'production') {
    if (!origins.length) throw new Error('Production requires explicit CORS_ALLOWED_ORIGINS');
    if (db.searchParams.getAll('sslmode').length !== 1 || db.searchParams.get('sslmode') !== 'verify-full') throw new Error('Production DATABASE_URL requires sslmode=verify-full');
    if (db.searchParams.has('user') || decodeURIComponent(db.username) === 'postgres') throw new Error('Production requires a non-superuser database role');
  }
  validatePaymentSettings(input, env.NODE_ENV);
  // ConfigModule installs only the keys returned by this validator.
  for (const key of [
    'SMS_PROVIDER', 'MYPROFUNNELS_SMS_API_KEY', 'MYPROFUNNELS_OTP_API_URL',
    'MYPROFUNNELS_OTP_VERIFY_URL', 'MYPROFUNNELS_OTP_ID', 'MYPROFUNNELS_OTP_LENGTH',
    'MYPROFUNNELS_OTP_EXPIRY',
    'SUPER_ADMIN_PHONE', 'ADMIN_RECENT_AUTH_MINUTES', 'APP_VERSION',
    'PAYMENT_PROVIDER', 'PAYMENTS_ENABLED', 'RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET',
    'DISTRIBUTION_CHANNEL',
    'STORE_BILLING_ENABLED', 'STORE_BILLING_MODE', 'STORE_BILLING_LIVE_APPROVED',
    'GOOGLE_PLAY_CREDENTIALS_FILE', 'GOOGLE_PLAY_PACKAGE_NAME', 'GOOGLE_RTDN_AUDIENCE', 'GOOGLE_RTDN_SERVICE_ACCOUNT',
    'APPLE_BUNDLE_ID', 'APPLE_IAP_KEY_FILE', 'APPLE_IAP_KEY_ID', 'APPLE_IAP_ISSUER_ID', 'APPLE_ROOT_CERT_FILES', 'APPLE_APP_ID',
    'RECEIPT_TAX_INFORMATION',
    'MUX_ENABLED', 'MUX_TOKEN_ID', 'MUX_TOKEN_SECRET', 'MUX_ENVIRONMENT_ID',
    'MUX_SIGNING_KEY_ID', 'MUX_SIGNING_PRIVATE_KEY', 'MUX_WEBHOOK_SECRET',
    'FIREBASE_ENABLED', 'GOOGLE_APPLICATION_CREDENTIALS',
    'FIREBASE_PROJECT_ID', 'FIREBASE_CLIENT_EMAIL', 'FIREBASE_PRIVATE_KEY',
    'ZOOM_ENABLED', 'ZOOM_ACCOUNT_ID', 'ZOOM_CLIENT_ID', 'ZOOM_CLIENT_SECRET',
    'ZOOM_HOST_USER_ID', 'ZOOM_WEBHOOK_SECRET', 'ZOOM_WEBHOOK_SECRET_TOKEN',
    'ZOOM_MEETING_SDK_KEY', 'ZOOM_MEETING_SDK_SECRET', 'ZOOM_SDK_KEY', 'ZOOM_SDK_SECRET',
  ]) {
    if (typeof input[key] === 'string') Object.assign(env, { [key]: input[key] });
  }
  return env;
}

export function allowedOrigins(value: string): string[] {
  return value.split(',').map(origin => origin.trim()).filter(Boolean);
}
