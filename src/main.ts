import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import { configureHttp } from './common/http.js';

async function bootstrap(): Promise<void> {
  // Dynamic import keeps configuration failures inside the sanitized startup boundary.
  const { AppModule } = await import('./app.module.js');
  const app = await NestFactory.create(AppModule, { rawBody: true, abortOnError: false, logger: ['log', 'warn'] });
  configureHttp(app);
  const config = app.get(ConfigService);
  try { await app.listen(config.getOrThrow<number>('PORT'), config.getOrThrow<string>('BIND_HOST')); }
  catch { await app.close(); throw new Error('Startup failed'); }
}

bootstrap().catch(() => {
  new Logger('Bootstrap').error('Startup failed. Check environment configuration and port availability.');
  process.exitCode = 1;
});

