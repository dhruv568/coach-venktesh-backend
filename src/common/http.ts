import { randomUUID } from 'node:crypto';
import { Catch, HttpException, Logger, ValidationPipe, ForbiddenException } from '@nestjs/common';
import type { ArgumentsHost, ExceptionFilter, INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request, Response, NextFunction } from 'express';
import helmet from 'helmet';
import { allowedOrigins } from '../config/environment.js';
import { createRateLimiter } from './rate-limit.middleware.js';

export type RequestLog = (entry: Record<string, string | number>) => void;

const SAFE_AUTH_ERROR_CODES = new Set([
  'SESSION_REPLACED',
  'SESSION_EXPIRED',
  'SESSION_LOGGED_OUT',
  'SESSION_REVOKED',
  'UNAUTHORIZED',
  'RECENT_AUTH_REQUIRED',
  'CONFIRMATION_REQUIRED',
  'FEATURE_DISABLED',
  'MAINTENANCE_MODE',
  'UPDATE_REQUIRED',
  'OTP_INVALID',
  'OTP_EXPIRED',
  'OTP_MAX_ATTEMPTS',
  'OTP_CHALLENGE_INVALID',
  'OTP_RATE_LIMITED',
  'OTP_SERVICE_UNAVAILABLE',
  'ZOOM_SDK_NOT_CONFIGURED',
  'ZOOM_MEETING_UNAVAILABLE',
  'PAYMENT_GATEWAY_DISABLED',
  'PAYMENT_GATEWAY_UNAVAILABLE',
  'PAYMENT_BOOKING_EXPIRED',
  'PAYMENT_BOOKING_NOT_ELIGIBLE',
  'PAYMENT_ORDER_CONFLICT',
  'PAYMENT_SIGNATURE_INVALID',
  'PAYMENT_NOT_CAPTURED',
  'PAYMENT_AMOUNT_MISMATCH',
  'PAYMENT_CHANNEL_RESTRICTED',
  'PAYMENT_COURSE_ALREADY_OWNED',
  'PAYMENT_COURSE_NOT_ELIGIBLE',
  'PAYMENT_LIVE_CLASS_FULL',
  'PAYMENT_LIVE_CLASS_ALREADY_BOOKED',
  'PAYMENT_LIVE_CLASS_NOT_ELIGIBLE',
  'PAYMENT_RESERVATION_EXPIRED',
  'PAYMENT_ORDER_CANCELLED',
  'PAYMENT_ORDER_EXPIRED',
  'PAYMENT_REFUND_CONFLICT',
]);

export type ServerErrorHook = (entry: { statusCode: number; path: string; requestId?: string }) => void;

@Catch()
export class SafeExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(SafeExceptionFilter.name);
  constructor(private readonly onServerError?: ServerErrorHook) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const request = http.getRequest<Request>();
    const response = http.getResponse<Response>();
    const status = exception instanceof HttpException ? exception.getStatus() :
      (typeof exception === 'object' && exception !== null && 'type' in exception && exception.type === 'entity.parse.failed' ? 400 : typeof exception === 'object' && exception !== null && 'type' in exception && exception.type === 'entity.too.large' ? 413 : 500);
    const messages: Record<number, string> = { 400: 'Invalid request', 401: 'Unauthorized', 403: 'Request not allowed', 404: 'Resource not found', 409: 'Progress conflict; reload and retry', 413: 'Request too large' };
    const responseBody = exception instanceof HttpException ? exception.getResponse() : null;
    const rawCode =
      typeof responseBody === 'object' &&
      responseBody !== null &&
      'code' in responseBody &&
      typeof responseBody.code === 'string'
        ? responseBody.code
        : undefined;
    const code = rawCode && SAFE_AUTH_ERROR_CODES.has(rawCode) ? rawCode : undefined;
    let message =
      code &&
      typeof responseBody === 'object' &&
      responseBody !== null &&
      'message' in responseBody &&
      typeof responseBody.message === 'string'
        ? responseBody.message
        : undefined;
    // Creation failures need actionable feedback, without exposing database or provider payloads.
    if (!message && request.method === 'POST' && /^\/api\/v1\/admin\/(courses|live-sessions)$/.test(request.path)) {
      const detail = exception instanceof HttpException ? exception.message : '';
      if ([400, 404, 409].includes(status) && typeof responseBody === 'object' && responseBody !== null && 'message' in responseBody) {
        const value = responseBody.message;
        message = typeof value === 'string' ? value : Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').join('; ') : undefined;
      } else if (status === 503) {
        message = detail.startsWith('Zoom meeting cleanup failed.') ? detail
          : detail.includes('not configured') || detail.startsWith('Zoom integration is disabled') ? detail
          : detail.startsWith('Zoom OAuth') ? 'Zoom authentication failed. Check the active Server-to-Server OAuth app and account credentials in Zoom diagnostics.'
          : detail.startsWith('Zoom') ? 'Zoom could not confirm meeting creation. Check Zoom diagnostics and the host meeting list before retrying.'
          : undefined;
      }
      if (!message && status >= 500) message = 'Creation could not be confirmed. Refresh the list before retrying and provide the request ID to support.';
    }
    const requestId = response.locals['requestId'] as string | undefined;
    if (status >= 400 && request.method === 'POST' && /^\/api\/v1\/admin\/(courses|live-sessions)$/.test(request.path)) {
      const errorCode = typeof exception === 'object' && exception !== null && 'code' in exception && typeof exception.code === 'string' && /^P\d{4}$/.test(exception.code) ? exception.code : undefined;
      this.logger.warn({ event: 'admin_creation_failed', path: request.path, statusCode: status, requestId, ...(errorCode ? { databaseErrorCode: errorCode } : {}) });
    }
    if (status >= 500 && this.onServerError) {
      const cleanPath = (request?.path ?? '/unknown').slice(0, 100);
      this.onServerError({ statusCode: status, path: cleanPath, requestId });
    }
    response.status(status).json({
      statusCode: status,
      error: status >= 500 ? 'Internal server error' : (messages[status] ?? 'Request failed'),
      ...(code ? { code } : {}),
      ...(message ? { message } : {}),
      requestId,
    });
  }
}

export function configureHttp(app: INestApplication, writeLog?: RequestLog, onServerError?: ServerErrorHook): void {
  const config = app.get(ConfigService);
  const origins = allowedOrigins(config.getOrThrow<string>('CORS_ALLOWED_ORIGINS'));
  const logger = new Logger('HTTP');
  const emit = writeLog ?? ((entry) => logger.log(JSON.stringify(entry)));
  app.setGlobalPrefix('api/v1');
  app.use(helmet());
  app.use((request: Request, response: Response, next: NextFunction) => {
    const id = randomUUID();
    response.locals['requestId'] = id;
    response.setHeader('X-Request-Id', id);
    const start = performance.now();
    response.on('finish', () => {
      // Allowlist logging: never record URL/query, body, IP, cookies, headers or exception text.
      emit({ requestId: id, method: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(request.method) ? request.method : 'OTHER', statusCode: response.statusCode, durationMs: Math.round(performance.now() - start) });
    });
    if (request.headers.origin && !origins.includes(request.headers.origin)) return next(new ForbiddenException());
    next();
  });
  app.enableCors({ origin: origins, credentials: false, methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'], allowedHeaders: ['Content-Type', 'Authorization', 'X-Admin-Confirm'], maxAge: 600 });
  if (config.get<string>('NODE_ENV') !== 'test') {
    app.use('/api/v1/admin', createRateLimiter({ windowMs: 60_000, maxRequests: 120, keyPrefix: 'admin' }));
    app.use('/api/v1/auth', createRateLimiter({ windowMs: 60_000, maxRequests: 60, keyPrefix: 'auth' }));
    app.use('/api/v1/courses', createRateLimiter({ windowMs: 60_000, maxRequests: 120, keyPrefix: 'courses' }));
    app.use('/api/v1/notifications', createRateLimiter({ windowMs: 60_000, maxRequests: 60, keyPrefix: 'notifications' }));
    app.use('/api/v1/chat', createRateLimiter({ windowMs: 60_000, maxRequests: 120, keyPrefix: 'chat' }));
  }
  app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true, forbidUnknownValues: true, transformOptions: { enableImplicitConversion: false }, validationError: { target: false, value: false } }));
  app.useGlobalFilters(new SafeExceptionFilter(onServerError));
  app.enableShutdownHooks();
}
