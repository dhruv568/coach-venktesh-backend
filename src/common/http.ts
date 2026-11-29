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
]);

export type ServerErrorHook = (entry: { statusCode: number; path: string; requestId?: string }) => void;

@Catch()
export class SafeExceptionFilter implements ExceptionFilter {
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
    const message =
      code &&
      typeof responseBody === 'object' &&
      responseBody !== null &&
      'message' in responseBody &&
      typeof responseBody.message === 'string'
        ? responseBody.message
        : undefined;
    const requestId = response.locals['requestId'] as string | undefined;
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
