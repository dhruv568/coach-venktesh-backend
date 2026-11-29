import { plainToInstance } from 'class-transformer';
import { IsIn, IsInt, IsString, Max, Min, validateSync } from 'class-validator';

class Environment {
  @IsIn(['development', 'test', 'production'])
  NODE_ENV!: 'development' | 'test' | 'production';

  @IsInt() @Min(1) @Max(65535)
  PORT!: number;

  @IsString()
  DATABASE_URL!: string;

  @IsString()
  CORS_ALLOWED_ORIGINS!: string;

  @IsIn(['127.0.0.1', '0.0.0.0', '::1'])
  BIND_HOST!: string;
}

export function validateEnvironment(input: Record<string, unknown>): Environment {
  const env = plainToInstance(Environment, {
    NODE_ENV: input['NODE_ENV'],
    PORT: typeof input['PORT'] === 'string' && /^\d+$/.test(input['PORT']) ? Number(input['PORT']) : input['PORT'],
    DATABASE_URL: input['DATABASE_URL'],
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
  // ConfigModule installs only the keys returned by this validator.
  for (const key of [
    'SMS_PROVIDER', 'MYPROFUNNELS_SMS_API_KEY', 'MYPROFUNNELS_OTP_API_URL',
    'MYPROFUNNELS_OTP_VERIFY_URL', 'MYPROFUNNELS_OTP_ID', 'MYPROFUNNELS_OTP_LENGTH',
    'MYPROFUNNELS_OTP_EXPIRY',
    'SUPER_ADMIN_PHONE', 'ADMIN_RECENT_AUTH_MINUTES', 'APP_VERSION',
    'PAYMENT_PROVIDER', 'PAYMENTS_ENABLED', 'RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET',
    'MUX_ENABLED', 'MUX_TOKEN_ID', 'MUX_TOKEN_SECRET', 'MUX_ENVIRONMENT_ID',
    'MUX_SIGNING_KEY_ID', 'MUX_SIGNING_PRIVATE_KEY', 'MUX_WEBHOOK_SECRET',
    'FIREBASE_ENABLED', 'GOOGLE_APPLICATION_CREDENTIALS',
    'FIREBASE_PROJECT_ID', 'FIREBASE_CLIENT_EMAIL', 'FIREBASE_PRIVATE_KEY',
    'ZOOM_ENABLED', 'ZOOM_ACCOUNT_ID', 'ZOOM_CLIENT_ID', 'ZOOM_CLIENT_SECRET',
    'ZOOM_HOST_USER_ID', 'ZOOM_WEBHOOK_SECRET',
  ]) {
    if (typeof input[key] === 'string') Object.assign(env, { [key]: input[key] });
  }
  return env;
}

export function allowedOrigins(value: string): string[] {
  return value.split(',').map(origin => origin.trim()).filter(Boolean);
}
