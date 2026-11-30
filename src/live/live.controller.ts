import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  ParseUUIDPipe,
  Query,
  UseGuards,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { LiveService } from './live.service.js';
import { QueryLiveSessionsDto } from './dto/query-live-sessions.dto.js';
import { RegisterSessionDto } from './dto/register-session.dto.js';
import { AuthGuard } from '../auth/guards/auth.guard.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { SessionService } from '../auth/services/session.service.js';
import type { User, UserProfile } from '../generated/prisma/client.js';
import { FeatureFlagGuard, RequireFeature } from '../remote-config/feature-flag.guard.js';

@Controller('live-sessions')
@UseGuards(FeatureFlagGuard)
@RequireFeature('live_classes_enabled')
export class LiveController {
  constructor(
    private readonly liveService: LiveService,
    private readonly sessionService: SessionService,
  ) {}

  private async resolveOptionalUserId(req: Request): Promise<string | undefined> {
    const authHeader = req.headers.authorization;
    if (authHeader && typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7);
      const validated = await this.sessionService.validateSession(token);
      if (validated) {
        return validated.user.id;
      }
    }
    return undefined;
  }

  @Get()
  async listSessions(@Query() query: QueryLiveSessionsDto, @Req() req: Request) {
    const userId = await this.resolveOptionalUserId(req);
    return this.liveService.listPublishedSessions(query, userId);
  }

  @Get(':sessionId')
  async getSession(@Param('sessionId', ParseUUIDPipe) sessionId: string, @Req() req: Request) {
    const userId = await this.resolveOptionalUserId(req);
    return this.liveService.getPublishedSessionById(sessionId, userId);
  }

  @Post(':sessionId/register')
  @UseGuards(AuthGuard)
  async register(
    @CurrentUser() user: User & { profile: UserProfile | null },
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
    @Body() dto: RegisterSessionDto,
  ) {
    return this.liveService.register(user.id, sessionId, dto);
  }

  @Post(':sessionId/cancel-registration')
  @UseGuards(AuthGuard)
  async cancelRegistration(
    @CurrentUser() user: User & { profile: UserProfile | null },
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
  ) {
    return this.liveService.cancelRegistration(user.id, sessionId);
  }

  @Post(':sessionId/join')
  @UseGuards(AuthGuard)
  async joinSession(
    @CurrentUser() user: User & { profile: UserProfile | null },
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
  ) {
    return this.liveService.joinSession(user.id, sessionId);
  }
}
