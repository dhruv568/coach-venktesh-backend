import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import type { User } from '../generated/prisma/client.js';
import { AuthGuard } from '../auth/guards/auth.guard.js';
import { PermissionsGuard } from '../auth/guards/permissions.guard.js';
import { RecentAuthGuard } from '../auth/guards/recent-auth.guard.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { RequirePermissions } from '../auth/decorators/permissions.decorator.js';
import { RequireRecentAuth } from '../auth/decorators/recent-auth.decorator.js';
import { RemoteConfigService } from './remote-config.service.js';
import {
  AppConfigQueryDto,
  SaveRemoteConfigDraftDto,
  UpdateAppUpdatesDto,
} from './remote-config.dto.js';

@Controller('app-config')
export class PublicAppConfigController {
  constructor(private readonly remoteConfig: RemoteConfigService) {}

  @Get()
  async getPublicConfig(@Query() query: AppConfigQueryDto) {
    return this.remoteConfig.getPublicAppConfig(query);
  }
}

@Controller('admin')
@UseGuards(AuthGuard, PermissionsGuard, RecentAuthGuard)
export class AdminRemoteConfigController {
  constructor(private readonly remoteConfig: RemoteConfigService) {}

  private requestId(req: Request): string {
    return (req.res?.locals['requestId'] as string | undefined) ?? 'unknown';
  }

  @Get('remote-config')
  @RequirePermissions('remote_config:read')
  async getOverview() {
    return this.remoteConfig.getAdminOverview();
  }

  @Post('remote-config/drafts')
  @RequirePermissions('remote_config:write')
  async saveDraft(
    @CurrentUser() actor: User,
    @Body() dto: SaveRemoteConfigDraftDto,
    @Req() req: Request,
  ) {
    return this.remoteConfig.saveDraft(actor, dto, this.requestId(req));
  }

  @Get('remote-config/versions/:id/preview')
  @RequirePermissions('remote_config:read')
  async preview(@Param('id', ParseUUIDPipe) id: string) {
    return this.remoteConfig.previewVersion(id);
  }

  @Post('remote-config/versions/:id/publish')
  @RequirePermissions('remote_config:publish')
  @RequireRecentAuth({ requireConfirmationHeader: true })
  async publish(
    @CurrentUser() actor: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: Request,
  ) {
    return this.remoteConfig.publishVersion(actor, id, this.requestId(req));
  }

  @Post('remote-config/versions/:id/restore')
  @RequirePermissions('remote_config:publish')
  @RequireRecentAuth({ requireConfirmationHeader: true })
  async restore(
    @CurrentUser() actor: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: Request,
  ) {
    return this.remoteConfig.restoreVersion(actor, id, this.requestId(req));
  }

  @Get('app-updates')
  @RequirePermissions('remote_config:read')
  async getAppUpdates() {
    const active = await this.remoteConfig.getActivePublished();
    return {
      versionNumber: active.versionNumber,
      publishedAt: active.publishedAt,
      appUpdates: active.payload.appUpdates,
    };
  }

  @Put('app-updates')
  @RequirePermissions('app_updates:write')
  @RequireRecentAuth({ requireConfirmationHeader: true })
  async updateAppUpdates(
    @CurrentUser() actor: User,
    @Body() dto: UpdateAppUpdatesDto,
    @Req() req: Request,
  ) {
    return this.remoteConfig.updateAppUpdates(actor, dto, this.requestId(req));
  }
}
