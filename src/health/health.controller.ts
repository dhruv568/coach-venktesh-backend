import { Controller, Get, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Response } from 'express';
import { PrismaService } from '../database/prisma.service.js';

@Controller('health')
export class HealthController {
  constructor(private readonly database: PrismaService, private readonly config: ConfigService) {}
  @Get()
  async health(@Res({ passthrough: true }) response: Response): Promise<Record<string, string>> {
    const connected = await this.database.isAvailable();
    response.status(connected ? 200 : 503).setHeader('Cache-Control', 'no-store');
    return { status: connected ? 'ok' : 'degraded', environment: this.config.getOrThrow<string>('NODE_ENV'), database: connected ? 'up' : 'down' };
  }
}
