import { Injectable, Logger } from '@nestjs/common';
import type { OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client.js';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly safeLogger = new Logger('Database');
  constructor(config: ConfigService) {
    super({ adapter: new PrismaPg({
      connectionString: config.getOrThrow<string>('DATABASE_URL'),
      max: 5,
      connectionTimeoutMillis: 2000,
      idleTimeoutMillis: 10000,
      query_timeout: 2000,
      options: '-c timezone=UTC -c statement_timeout=2000',
    }), log: [] });
  }
  async onModuleInit(): Promise<void> {
    try { await this.$connect(); } catch { this.safeLogger.warn('Database unavailable; health endpoint will report degraded status.'); }
  }
  async isAvailable(): Promise<boolean> {
    try { await this.$queryRaw`SELECT 1`; return true; } catch { return false; }
  }
  async onModuleDestroy(): Promise<void> { await this.$disconnect(); }
}
