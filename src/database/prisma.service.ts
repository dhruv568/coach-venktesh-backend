import { Injectable, Logger } from '@nestjs/common';
import type { OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client.js';

function readValidatedPoolInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (!Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly safeLogger = new Logger('Database');
  constructor(config: ConfigService) {
    const max = readValidatedPoolInt(config.get('DATABASE_POOL_MAX'), 5, 1, 50);
    const connectionTimeoutMillis = readValidatedPoolInt(config.get('DATABASE_CONNECTION_TIMEOUT_MS'), 5000, 1000, 30000);
    const idleTimeoutMillis = readValidatedPoolInt(config.get('DATABASE_IDLE_TIMEOUT_MS'), 10000, 1000, 60000);
    const queryTimeoutMs = readValidatedPoolInt(config.get('DATABASE_QUERY_TIMEOUT_MS'), 10000, 1000, 60000);
    super({ adapter: new PrismaPg({
      connectionString: config.getOrThrow<string>('DATABASE_URL'),
      max,
      connectionTimeoutMillis,
      idleTimeoutMillis,
      query_timeout: queryTimeoutMs,
      options: `-c timezone=UTC -c statement_timeout=${queryTimeoutMs}`,
    }), log: [] });
  }
  async onModuleInit(): Promise<void> {
    try { await this.$connect(); } catch { this.safeLogger.warn('Database unavailable; health endpoint will report degraded status.'); }
  }
  async isAvailable(): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.$queryRaw`SELECT 1`,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Health check timed out')), 2500);
        }),
      ]);
      return true;
    } catch {
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  async onModuleDestroy(): Promise<void> { await this.$disconnect(); }
}
