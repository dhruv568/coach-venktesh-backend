import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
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
  CreateBannerDto,
  CreateTestimonialDto,
  ReplaceBannersDto,
  ReplaceHomeCategoriesDto,
  ReplaceTestimonialsDto,
  SaveRemoteConfigDraftDto,
  UpdateAppUpdatesDto,
  UpdateBannerDto,
  UpdateFeaturedCoursesDto,
  UpdateSocialLinksDto,
  UpdateTestimonialDto,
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

  // ---- Dynamic Homepage Management (Super Admin) ----

  @Get('homepage')
  @RequirePermissions('remote_config:read')
  async getHomepageOverview() {
    return this.remoteConfig.getAdminHomepageOverview();
  }

  @Get('homepage/banners')
  @RequirePermissions('remote_config:read')
  async getBanners() {
    const overview = await this.remoteConfig.getAdminHomepageOverview();
    return { versionNumber: overview.versionNumber, banners: overview.banners };
  }

  @Put('homepage/banners')
  @RequirePermissions('remote_config:publish')
  @RequireRecentAuth({ requireConfirmationHeader: true })
  async replaceBanners(
    @CurrentUser() actor: User,
    @Body() dto: ReplaceBannersDto,
    @Req() req: Request,
  ) {
    return this.remoteConfig.replaceBanners(actor, dto, this.requestId(req));
  }

  @Post('homepage/banners')
  @RequirePermissions('remote_config:publish')
  @RequireRecentAuth({ requireConfirmationHeader: true })
  async createBanner(
    @CurrentUser() actor: User,
    @Body() dto: CreateBannerDto,
    @Req() req: Request,
  ) {
    return this.remoteConfig.createBanner(actor, dto, this.requestId(req));
  }

  @Patch('homepage/banners/:bannerId')
  @RequirePermissions('remote_config:publish')
  @RequireRecentAuth({ requireConfirmationHeader: true })
  async updateBanner(
    @CurrentUser() actor: User,
    @Param('bannerId') bannerId: string,
    @Body() dto: UpdateBannerDto,
    @Req() req: Request,
  ) {
    return this.remoteConfig.updateBanner(actor, bannerId, dto, this.requestId(req));
  }

  @Delete('homepage/banners/:bannerId')
  @RequirePermissions('remote_config:publish')
  @RequireRecentAuth({ requireConfirmationHeader: true })
  async deleteBanner(
    @CurrentUser() actor: User,
    @Param('bannerId') bannerId: string,
    @Req() req: Request,
  ) {
    return this.remoteConfig.deleteBanner(actor, bannerId, this.requestId(req));
  }

  @Get('homepage/categories')
  @RequirePermissions('remote_config:read')
  async getCategories() {
    const overview = await this.remoteConfig.getAdminHomepageOverview();
    return { versionNumber: overview.versionNumber, homeCategories: overview.homeCategories };
  }

  @Put('homepage/categories')
  @RequirePermissions('remote_config:publish')
  @RequireRecentAuth({ requireConfirmationHeader: true })
  async replaceCategories(
    @CurrentUser() actor: User,
    @Body() dto: ReplaceHomeCategoriesDto,
    @Req() req: Request,
  ) {
    return this.remoteConfig.replaceHomeCategories(actor, dto, this.requestId(req));
  }

  @Get('homepage/featured-courses')
  @RequirePermissions('remote_config:read')
  async getFeaturedCourses() {
    const overview = await this.remoteConfig.getAdminHomepageOverview();
    return {
      versionNumber: overview.versionNumber,
      featuredCourseIds: overview.featuredCourseIds,
      featuredCourses: overview.featuredCourses,
    };
  }

  @Put('homepage/featured-courses')
  @RequirePermissions('remote_config:publish')
  @RequireRecentAuth({ requireConfirmationHeader: true })
  async updateFeaturedCourses(
    @CurrentUser() actor: User,
    @Body() dto: UpdateFeaturedCoursesDto,
    @Req() req: Request,
  ) {
    return this.remoteConfig.updateFeaturedCourses(actor, dto, this.requestId(req));
  }

  @Get('homepage/testimonials')
  @RequirePermissions('remote_config:read')
  async getTestimonials() {
    const overview = await this.remoteConfig.getAdminHomepageOverview();
    return { versionNumber: overview.versionNumber, testimonials: overview.testimonials };
  }

  @Put('homepage/testimonials')
  @RequirePermissions('remote_config:publish')
  @RequireRecentAuth({ requireConfirmationHeader: true })
  async replaceTestimonials(
    @CurrentUser() actor: User,
    @Body() dto: ReplaceTestimonialsDto,
    @Req() req: Request,
  ) {
    return this.remoteConfig.replaceTestimonials(actor, dto, this.requestId(req));
  }

  @Post('homepage/testimonials')
  @RequirePermissions('remote_config:publish')
  @RequireRecentAuth({ requireConfirmationHeader: true })
  async createTestimonial(
    @CurrentUser() actor: User,
    @Body() dto: CreateTestimonialDto,
    @Req() req: Request,
  ) {
    return this.remoteConfig.createTestimonial(actor, dto, this.requestId(req));
  }

  @Patch('homepage/testimonials/:testimonialId')
  @RequirePermissions('remote_config:publish')
  @RequireRecentAuth({ requireConfirmationHeader: true })
  async updateTestimonial(
    @CurrentUser() actor: User,
    @Param('testimonialId') testimonialId: string,
    @Body() dto: UpdateTestimonialDto,
    @Req() req: Request,
  ) {
    return this.remoteConfig.updateTestimonial(actor, testimonialId, dto, this.requestId(req));
  }

  @Delete('homepage/testimonials/:testimonialId')
  @RequirePermissions('remote_config:publish')
  @RequireRecentAuth({ requireConfirmationHeader: true })
  async deleteTestimonial(
    @CurrentUser() actor: User,
    @Param('testimonialId') testimonialId: string,
    @Req() req: Request,
  ) {
    return this.remoteConfig.deleteTestimonial(actor, testimonialId, this.requestId(req));
  }

  @Get('homepage/social-links')
  @RequirePermissions('remote_config:read')
  async getSocialLinks() {
    const overview = await this.remoteConfig.getAdminHomepageOverview();
    return { versionNumber: overview.versionNumber, socialLinks: overview.socialLinks };
  }

  @Put('homepage/social-links')
  @RequirePermissions('remote_config:publish')
  @RequireRecentAuth({ requireConfirmationHeader: true })
  async updateSocialLinks(
    @CurrentUser() actor: User,
    @Body() dto: UpdateSocialLinksDto,
    @Req() req: Request,
  ) {
    return this.remoteConfig.updateSocialLinks(actor, dto, this.requestId(req));
  }
}
