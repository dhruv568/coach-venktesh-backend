import { randomUUID } from 'node:crypto';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma, User } from '../generated/prisma/client.js';
import { PrismaService } from '../database/prisma.service.js';
import { AuditService } from '../admin/audit.service.js';
import {
  defaultMediaStorageProvider,
  normalizeOptionalHttpsUrl,
} from '../common/media-storage.js';
import {
  compareSemver,
  DEFAULT_HOME_CATEGORIES,
  DEFAULT_REMOTE_CONFIG,
  isApprovedInternalRoute,
  type AppConfigQueryDto,
  type BannerActionType,
  type CreateBannerDto,
  type CreateTestimonialDto,
  type HomeCategory,
  type RemoteBanner,
  type RemoteConfigPayload,
  type RemoteSocialLinks,
  type RemoteTestimonial,
  type ReplaceBannersDto,
  type ReplaceHomeCategoriesDto,
  type ReplaceTestimonialsDto,
  type SaveRemoteConfigDraftDto,
  type UpdateAppUpdatesDto,
  type UpdateBannerDto,
  type UpdateFeaturedCoursesDto,
  type UpdateSocialLinksDto,
  type UpdateTestimonialDto,
} from './remote-config.dto.js';

const CACHE_TTL_MS = 15_000;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EMAIL_PATTERN = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/;
const PHONE_PATTERN = /(?:\+?\d[\s().-]?){9,15}/;
const SENSITIVE_PATTERN = /(-----BEGIN|rzp_live_|rzp_test_|Bearer\s+[A-Za-z0-9._-]{16,})/i;

@Injectable()
export class RemoteConfigService {
  private cachedPublished: {
    versionId: string | null;
    versionNumber: number;
    publishedAt: string | null;
    payload: RemoteConfigPayload;
    loadedAt: number;
  } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  invalidateCache(): void {
    this.cachedPublished = null;
  }

  private normalizeBanner(raw: Partial<RemoteBanner>): RemoteBanner {
    const subtitle = (raw.description ?? raw.subtitle ?? '').trim();
    const ctaRoute = (raw.ctaRoute ?? '/courses').trim() || '/courses';
    const actionType: BannerActionType = raw.actionType ?? 'route';
    const actionTarget = raw.actionTarget !== undefined
      ? (raw.actionTarget?.trim() || null)
      : (actionType === 'route' ? ctaRoute : null);

    return {
      id: (raw.id ?? 'banner').trim(),
      title: (raw.title ?? '').trim(),
      subtitle,
      description: subtitle,
      ctaLabel: (raw.ctaLabel ?? 'Explore Courses').trim() || 'Explore Courses',
      ctaRoute,
      imageUrl: raw.imageUrl?.trim() || null,
      active: raw.active ?? true,
      order: raw.order ?? 0,
      actionType,
      actionTarget,
      aspectRatio: raw.aspectRatio ?? null,
      publishStartAt: raw.publishStartAt?.trim() || null,
      publishEndAt: raw.publishEndAt?.trim() || null,
    };
  }

  private normalizeTestimonial(raw: Partial<RemoteTestimonial>): RemoteTestimonial {
    const quote = (raw.testimonial ?? raw.quote ?? '').trim();
    const avatarUrl = (raw.photoUrl ?? raw.avatarUrl)?.trim() || null;
    const active = raw.active ?? true;
    return {
      id: (raw.id ?? 'testimonial').trim(),
      studentName: (raw.studentName ?? '').trim(),
      quote,
      rating: Math.max(1, Math.min(5, Math.round(raw.rating ?? 5))),
      avatarUrl,
      active,
      order: raw.order ?? 0,
      consentGiven: raw.consentGiven ?? false,
    };
  }

  private normalizeSocialLinks(raw?: Partial<RemoteSocialLinks>): RemoteSocialLinks {
    return {
      instagramUrl: raw?.instagramUrl?.trim() ?? '',
      youtubeUrl: raw?.youtubeUrl?.trim() ?? '',
      facebookUrl: raw?.facebookUrl?.trim() ?? '',
      websiteUrl: raw?.websiteUrl?.trim() ?? '',
    };
  }

  private mergeWithDefaults(raw: unknown): RemoteConfigPayload {
    const obj = typeof raw === 'object' && raw !== null ? (raw as Partial<RemoteConfigPayload>) : {};
    const banners = Array.isArray(obj.banners)
      ? obj.banners.map((b) => this.normalizeBanner(b))
      : DEFAULT_REMOTE_CONFIG.banners.map((b) => this.normalizeBanner(b));
    const homeCategories = Array.isArray(obj.homeCategories)
      ? obj.homeCategories.map((c) => ({
          id: (c.id ?? '').trim(),
          title: (c.title ?? '').trim(),
          subtitle: (c.subtitle ?? '').trim(),
          route: (c.route ?? '/courses').trim(),
          iconKey: (c.iconKey ?? 'courses').trim(),
          order: c.order ?? 0,
          visible: c.visible ?? true,
        }))
      : DEFAULT_HOME_CATEGORIES.map((c) => ({ ...c }));
    const featuredCourseIds = Array.isArray(obj.featuredCourseIds)
      ? obj.featuredCourseIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      : [];
    const testimonials = Array.isArray(obj.testimonials)
      ? obj.testimonials.map((t) => this.normalizeTestimonial(t))
      : [];

    return {
      banners,
      announcements: Array.isArray(obj.announcements)
        ? obj.announcements
        : DEFAULT_REMOTE_CONFIG.announcements,
      homeCategories,
      featuredCourseIds,
      testimonials,
      socialLinks: this.normalizeSocialLinks(obj.socialLinks),
      welcomeMessage: {
        ...DEFAULT_REMOTE_CONFIG.welcomeMessage,
        ...(obj.welcomeMessage ?? {}),
      },
      supportContact: {
        ...DEFAULT_REMOTE_CONFIG.supportContact,
        ...(obj.supportContact ?? {}),
      },
      sections: {
        ...DEFAULT_REMOTE_CONFIG.sections,
        ...(obj.sections ?? {}),
        promotionalSections: Array.isArray(obj.sections?.promotionalSections)
          ? obj.sections.promotionalSections
          : DEFAULT_REMOTE_CONFIG.sections.promotionalSections,
      },
      maintenance: {
        ...DEFAULT_REMOTE_CONFIG.maintenance,
        ...(obj.maintenance ?? {}),
      },
      featureFlags: {
        ...DEFAULT_REMOTE_CONFIG.featureFlags,
        ...(obj.featureFlags ?? {}),
      },
      appUpdates: {
        android: {
          ...DEFAULT_REMOTE_CONFIG.appUpdates.android,
          ...(obj.appUpdates?.android ?? {}),
        },
        ios: {
          ...DEFAULT_REMOTE_CONFIG.appUpdates.ios,
          ...(obj.appUpdates?.ios ?? {}),
        },
        updateMessage:
          obj.appUpdates?.updateMessage ?? DEFAULT_REMOTE_CONFIG.appUpdates.updateMessage,
      },
    };
  }

  private extractTargetId(target: string, prefixPattern: RegExp): string {
    const cleaned = target.replace(prefixPattern, '').trim();
    if (!UUID_REGEX.test(cleaned)) {
      throw new BadRequestException('Target identifier must be a valid UUID or approved resource route');
    }
    return cleaned;
  }

  private assertNoPiiOrSecrets(value: string, fieldName: string): void {
    if (EMAIL_PATTERN.test(value) || PHONE_PATTERN.test(value) || SENSITIVE_PATTERN.test(value)) {
      throw new BadRequestException(`${fieldName} must not contain email addresses, phone numbers, or secrets`);
    }
  }

  private async validatePayloadRules(
    payload: RemoteConfigPayload,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<void> {
    // 1. Validate app update policies
    for (const [platform, cfg] of [
      ['android', payload.appUpdates.android],
      ['ios', payload.appUpdates.ios],
    ] as const) {
      if (compareSemver(cfg.recommendedVersion, cfg.minimumSupportedVersion) < 0) {
        throw new BadRequestException(
          `${platform} recommendedVersion cannot be lower than minimumSupportedVersion`,
        );
      }
      if (cfg.storeUrl) {
        let parsed: URL;
        try {
          parsed = new URL(cfg.storeUrl);
        } catch {
          throw new BadRequestException(`${platform} storeUrl must be a valid HTTPS store URL`);
        }
        if (parsed.protocol !== 'https:') {
          throw new BadRequestException(`${platform} storeUrl must use HTTPS`);
        }
        const allowedHosts =
          platform === 'android' ? ['play.google.com'] : ['apps.apple.com'];
        if (!allowedHosts.includes(parsed.hostname)) {
          throw new BadRequestException(
            `${platform} storeUrl must point to an official store (${allowedHosts.join(', ')})`,
          );
        }
      }
    }

    // 2. Validate banners
    const bannerIds = new Set<string>();
    const courseTargets = new Set<string>();
    const bookingTargets = new Set<string>();
    const liveTargets = new Set<string>();

    for (const banner of payload.banners) {
      if (!banner.id || bannerIds.has(banner.id)) {
        throw new BadRequestException('Each banner must have a unique non-empty id');
      }
      bannerIds.add(banner.id);

      if (banner.imageUrl) {
        banner.imageUrl = defaultMediaStorageProvider.validateImageReference(
          banner.imageUrl,
          `banners[${banner.id}].imageUrl`,
        );
      }
      if (banner.aspectRatio !== null && banner.aspectRatio !== undefined) {
        if (!Number.isFinite(banner.aspectRatio) || banner.aspectRatio < 0.2 || banner.aspectRatio > 5) {
          throw new BadRequestException(`banners[${banner.id}].aspectRatio must be between 0.2 and 5`);
        }
      }

      let startMs: number | null = null;
      let endMs: number | null = null;
      if (banner.publishStartAt) {
        startMs = Date.parse(banner.publishStartAt);
        if (Number.isNaN(startMs)) {
          throw new BadRequestException(`banners[${banner.id}].publishStartAt must be a valid ISO date`);
        }
        banner.publishStartAt = new Date(startMs).toISOString();
      }
      if (banner.publishEndAt) {
        endMs = Date.parse(banner.publishEndAt);
        if (Number.isNaN(endMs)) {
          throw new BadRequestException(`banners[${banner.id}].publishEndAt must be a valid ISO date`);
        }
        banner.publishEndAt = new Date(endMs).toISOString();
      }
      if (startMs !== null && endMs !== null && startMs > endMs) {
        throw new BadRequestException(`banners[${banner.id}].publishStartAt cannot be after publishEndAt`);
      }

      if (!isApprovedInternalRoute(banner.ctaRoute)) {
        throw new BadRequestException(`banners[${banner.id}].ctaRoute must be an approved internal route`);
      }

      const actionType = banner.actionType ?? 'route';
      const target = (banner.actionTarget ?? '').trim();
      switch (actionType) {
        case 'external_url':
          if (!target) {
            throw new BadRequestException(`banners[${banner.id}].actionTarget is required for external_url`);
          }
          banner.actionTarget = defaultMediaStorageProvider.validateImageReference(
            target,
            `banners[${banner.id}].actionTarget`,
          );
          break;
        case 'route':
          if (target && !isApprovedInternalRoute(target)) {
            throw new BadRequestException(`banners[${banner.id}].actionTarget must be an approved internal route`);
          }
          break;
        case 'course':
          if (target) {
            const id = this.extractTargetId(target, /^\/(?:courses\/course|home\/course)\//);
            courseTargets.add(id);
          }
          break;
        case 'booking':
          if (target) {
            const id = this.extractTargetId(target, /^\/(?:bookings\/services|home\/service)\//);
            bookingTargets.add(id);
          }
          break;
        case 'live_session':
          if (target) {
            const id = this.extractTargetId(target, /^\/home\/(?:live|session)\//);
            liveTargets.add(id);
          }
          break;
      }
    }

    // 3. Validate homepage categories
    const catIds = new Set<string>();
    for (const cat of payload.homeCategories) {
      if (!cat.id || catIds.has(cat.id)) {
        throw new BadRequestException('Each home category must have a unique non-empty id');
      }
      catIds.add(cat.id);
      if (!cat.title) {
        throw new BadRequestException(`homeCategories[${cat.id}].title is required`);
      }
      if (!isApprovedInternalRoute(cat.route)) {
        throw new BadRequestException(`homeCategories[${cat.id}].route must be an approved internal route`);
      }
    }

    // 4. Validate featured courses
    const seenFeatured = new Set<string>();
    for (const cid of payload.featuredCourseIds) {
      if (!UUID_REGEX.test(cid)) {
        throw new BadRequestException('Each featuredCourseIds entry must be a valid UUID');
      }
      if (seenFeatured.has(cid)) {
        throw new BadRequestException('featuredCourseIds must not contain duplicates');
      }
      seenFeatured.add(cid);
      courseTargets.add(cid);
    }

    // 5. DB verification for referenced courses, booking services, and live sessions
    if (courseTargets.size > 0 && typeof db.course?.findMany === 'function') {
      const targetIds = Array.from(courseTargets);
      const validCourses = await db.course.findMany({
        where: {
          id: { in: targetIds },
          publicationStatus: 'PUBLISHED',
          visibility: 'PUBLIC',
          category: { isActive: true },
        },
        select: { id: true },
      });
      if (validCourses.length !== targetIds.length) {
        throw new BadRequestException(
          'Referenced courses must exist, be PUBLISHED with PUBLIC visibility, and belong to an active category',
        );
      }
    }

    if (bookingTargets.size > 0 && typeof db.consultationService?.findMany === 'function') {
      const targetIds = Array.from(bookingTargets);
      const validServices = await db.consultationService.findMany({
        where: { id: { in: targetIds }, isActive: true },
        select: { id: true },
      });
      if (validServices.length !== targetIds.length) {
        throw new BadRequestException('Referenced consultation service must exist and be active');
      }
    }

    if (liveTargets.size > 0 && typeof db.liveSession?.findMany === 'function') {
      const targetIds = Array.from(liveTargets);
      const validSessions = await db.liveSession.findMany({
        where: { id: { in: targetIds }, publicationStatus: 'PUBLISHED' },
        select: { id: true },
      });
      if (validSessions.length !== targetIds.length) {
        throw new BadRequestException('Referenced live session must exist and be PUBLISHED');
      }
    }

    // 6. Validate testimonials (consent + privacy + optional HTTPS image)
    const testimonialIds = new Set<string>();
    for (const item of payload.testimonials) {
      if (!item.id || testimonialIds.has(item.id)) {
        throw new BadRequestException('Each testimonial must have a unique non-empty id');
      }
      testimonialIds.add(item.id);
      if (!item.studentName || !item.quote) {
        throw new BadRequestException(`testimonials[${item.id}] requires studentName and quote`);
      }
      this.assertNoPiiOrSecrets(item.studentName, `testimonials[${item.id}].studentName`);
      this.assertNoPiiOrSecrets(item.quote, `testimonials[${item.id}].quote`);
      if (item.active && !item.consentGiven) {
        throw new BadRequestException(
          `testimonials[${item.id}] requires explicit student consent before publication`,
        );
      }
      if (item.avatarUrl) {
        item.avatarUrl = defaultMediaStorageProvider.validateImageReference(
          item.avatarUrl,
          `testimonials[${item.id}].avatarUrl`,
        );
      }
    }

    // 7. Validate social media links (strictly HTTPS)
    payload.socialLinks = {
      instagramUrl: normalizeOptionalHttpsUrl(payload.socialLinks.instagramUrl, 'socialLinks.instagramUrl') ?? '',
      youtubeUrl: normalizeOptionalHttpsUrl(payload.socialLinks.youtubeUrl, 'socialLinks.youtubeUrl') ?? '',
      facebookUrl: normalizeOptionalHttpsUrl(payload.socialLinks.facebookUrl, 'socialLinks.facebookUrl') ?? '',
      websiteUrl: normalizeOptionalHttpsUrl(payload.socialLinks.websiteUrl, 'socialLinks.websiteUrl') ?? '',
    };

    // Keep maintenance.enabled and featureFlags.maintenance_mode synchronized
    payload.maintenance.enabled =
      payload.maintenance.enabled || payload.featureFlags.maintenance_mode;
    payload.featureFlags.maintenance_mode = payload.maintenance.enabled;
  }

  async getActivePublished(): Promise<{
    versionId: string | null;
    versionNumber: number;
    publishedAt: string | null;
    payload: RemoteConfigPayload;
  }> {
    const now = Date.now();
    if (this.cachedPublished && now - this.cachedPublished.loadedAt < CACHE_TTL_MS) {
      return this.cachedPublished;
    }

    if (typeof this.prisma.remoteConfigVersion?.findFirst !== 'function') {
      return {
        versionId: null,
        versionNumber: 0,
        publishedAt: null,
        payload: DEFAULT_REMOTE_CONFIG,
      };
    }

    const row = await this.prisma.remoteConfigVersion.findFirst({
      where: { status: 'PUBLISHED' },
      orderBy: { versionNumber: 'desc' },
    });

    const entry = {
      versionId: row?.id ?? null,
      versionNumber: row?.versionNumber ?? 0,
      publishedAt: row?.publishedAt?.toISOString() ?? null,
      payload: this.mergeWithDefaults(row?.configPayload),
      loadedAt: now,
    };
    this.cachedPublished = entry;
    return entry;
  }

  private isBannerScheduledNow(banner: RemoteBanner, nowMs: number): boolean {
    if (!banner.active) return false;
    if (banner.publishStartAt) {
      const start = Date.parse(banner.publishStartAt);
      if (!Number.isNaN(start) && start > nowMs) return false;
    }
    if (banner.publishEndAt) {
      const end = Date.parse(banner.publishEndAt);
      if (!Number.isNaN(end) && end < nowMs) return false;
    }
    return true;
  }

  private sanitizePublicTestimonial(t: RemoteTestimonial) {
    return {
      id: t.id,
      studentName: t.studentName,
      quote: t.quote,
      rating: t.rating,
      avatarUrl: t.avatarUrl ?? null,
      active: t.active,
      order: t.order,
    };
  }

  async getPublicAppConfig(query: AppConfigQueryDto) {
    const active = await this.getActivePublished();
    const { payload } = active;
    const platform = query.platform === 'ios' ? 'ios' : 'android';
    const platformUpdate = payload.appUpdates[platform];
    const nowMs = Date.now();

    let updateStatus: 'UP_TO_DATE' | 'OPTIONAL' | 'MANDATORY' = 'UP_TO_DATE';
    if (query.appVersion) {
      if (compareSemver(query.appVersion, platformUpdate.minimumSupportedVersion) < 0) {
        updateStatus = 'MANDATORY';
      } else if (
        platformUpdate.updateMode === 'MANDATORY' &&
        compareSemver(query.appVersion, platformUpdate.recommendedVersion) < 0
      ) {
        updateStatus = 'MANDATORY';
      } else if (
        platformUpdate.updateMode !== 'NONE' &&
        compareSemver(query.appVersion, platformUpdate.recommendedVersion) < 0
      ) {
        updateStatus = 'OPTIONAL';
      }
    } else if (platformUpdate.updateMode !== 'NONE') {
      updateStatus = platformUpdate.updateMode;
    }

    let publishedFeaturedIds = payload.featuredCourseIds;
    if (publishedFeaturedIds.length > 0 && typeof this.prisma.course?.findMany === 'function') {
      const valid = await this.prisma.course.findMany({
        where: {
          id: { in: publishedFeaturedIds },
          publicationStatus: 'PUBLISHED',
          visibility: 'PUBLIC',
          category: { isActive: true },
        },
        select: { id: true },
      });
      const validSet = new Set(valid.map((c) => c.id));
      publishedFeaturedIds = publishedFeaturedIds.filter((id) => validSet.has(id));
    }

    return {
      versionNumber: active.versionNumber,
      publishedAt: active.publishedAt,
      refreshIntervalSeconds: 300,
      banners: [...payload.banners]
        .filter((b) => this.isBannerScheduledNow(b, nowMs))
        .sort((a, b) => a.order - b.order),
      announcements: payload.announcements.filter((a) => a.active),
      homeCategories: [...payload.homeCategories]
        .filter((c) => c.visible)
        .sort((a, b) => a.order - b.order),
      featuredCourseIds: publishedFeaturedIds,
      testimonials: [...payload.testimonials]
        .filter((t) => t.active && t.consentGiven && t.studentName.trim() && t.quote.trim())
        .sort((a, b) => a.order - b.order)
        .map((t) => this.sanitizePublicTestimonial(t)),
      socialLinks: payload.socialLinks,
      welcomeMessage: payload.welcomeMessage,
      supportContact: payload.supportContact,
      sections: {
        ...payload.sections,
        promotionalSections: payload.sections.promotionalSections.filter((p) => p.active),
      },
      maintenance: payload.maintenance,
      featureFlags: payload.featureFlags,
      appUpdate: {
        platform,
        status: updateStatus,
        recommendedVersion: platformUpdate.recommendedVersion,
        minimumSupportedVersion: platformUpdate.minimumSupportedVersion,
        releaseNotes: platformUpdate.releaseNotes,
        storeUrl: platformUpdate.storeUrl,
        updateMessage: payload.appUpdates.updateMessage,
      },
    };
  }

  async getAdminOverview() {
    const active = await this.getActivePublished();
    const [latestDraft, history] = await Promise.all([
      this.prisma.remoteConfigVersion.findFirst({
        where: { status: 'DRAFT' },
        orderBy: { versionNumber: 'desc' },
      }),
      this.prisma.remoteConfigVersion.findMany({
        orderBy: { versionNumber: 'desc' },
        take: 25,
        include: {
          createdBy: { select: { id: true, profile: { select: { name: true } } } },
          publishedBy: { select: { id: true, profile: { select: { name: true } } } },
        },
      }),
    ]);

    return {
      activePublished: {
        id: active.versionId,
        versionNumber: active.versionNumber,
        publishedAt: active.publishedAt,
        configPayload: active.payload,
      },
      latestDraft: latestDraft
        ? {
            id: latestDraft.id,
            versionNumber: latestDraft.versionNumber,
            changeSummary: latestDraft.changeSummary,
            configPayload: this.mergeWithDefaults(latestDraft.configPayload),
            updatedAt: latestDraft.updatedAt,
          }
        : null,
      defaults: DEFAULT_REMOTE_CONFIG,
      history: history.map((v) => ({
        id: v.id,
        versionNumber: v.versionNumber,
        status: v.status,
        changeSummary: v.changeSummary,
        restoredFromVersionId: v.restoredFromVersionId,
        createdByName: v.createdBy?.profile?.name ?? 'System',
        publishedByName: v.publishedBy?.profile?.name ?? null,
        publishedAt: v.publishedAt,
        createdAt: v.createdAt,
      })),
    };
  }

  async saveDraft(actor: User, dto: SaveRemoteConfigDraftDto, requestId: string) {
    const payload = this.mergeWithDefaults(dto.configPayload);
    await this.validatePayloadRules(payload);

    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('remote_config_lock'))`;
      const existingDraft = await tx.remoteConfigVersion.findFirst({
        where: { status: 'DRAFT' },
        orderBy: { versionNumber: 'desc' },
      });

      if (existingDraft) {
        const updated = await tx.remoteConfigVersion.update({
          where: { id: existingDraft.id },
          data: {
            configPayload: payload as unknown as Prisma.InputJsonValue,
            changeSummary: dto.changeSummary?.trim() || existingDraft.changeSummary,
          },
        });
        await this.audit.record(
          {
            actorUserId: actor.id,
            actorRole: actor.role,
            actionType: 'REMOTE_CONFIG_UPDATE_DRAFT',
            targetResource: 'remote_config_version',
            targetId: updated.id,
            previousValues: { versionNumber: existingDraft.versionNumber },
            updatedValues: { versionNumber: updated.versionNumber, changeSummary: updated.changeSummary },
            result: 'SUCCESS',
            requestId,
          },
          tx,
        );
        return updated;
      }

      const maxRow = await tx.remoteConfigVersion.findFirst({
        orderBy: { versionNumber: 'desc' },
        select: { versionNumber: true },
      });
      const nextVersion = (maxRow?.versionNumber ?? 0) + 1;
      const created = await tx.remoteConfigVersion.create({
        data: {
          versionNumber: nextVersion,
          status: 'DRAFT',
          configPayload: payload as unknown as Prisma.InputJsonValue,
          changeSummary: dto.changeSummary?.trim() || 'Draft configuration',
          createdByUserId: actor.id,
        },
      });
      await this.audit.record(
        {
          actorUserId: actor.id,
          actorRole: actor.role,
          actionType: 'REMOTE_CONFIG_CREATE_DRAFT',
          targetResource: 'remote_config_version',
          targetId: created.id,
          updatedValues: { versionNumber: created.versionNumber, changeSummary: created.changeSummary },
          result: 'SUCCESS',
          requestId,
        },
        tx,
      );
      return created;
    });
  }

  async previewVersion(versionId: string) {
    const target = await this.prisma.remoteConfigVersion.findUnique({ where: { id: versionId } });
    if (!target) throw new NotFoundException('Configuration version not found');
    const current = await this.getActivePublished();
    const candidatePayload = this.mergeWithDefaults(target.configPayload);

    const changedKeys = (Object.keys(candidatePayload) as (keyof RemoteConfigPayload)[]).filter(
      (key) => JSON.stringify(current.payload[key]) !== JSON.stringify(candidatePayload[key]),
    );

    return {
      candidateVersion: {
        id: target.id,
        versionNumber: target.versionNumber,
        status: target.status,
        changeSummary: target.changeSummary,
      },
      activeVersionNumber: current.versionNumber,
      changedSections: changedKeys,
      currentPayload: current.payload,
      candidatePayload,
    };
  }

  async publishVersion(actor: User, versionId: string, requestId: string) {
    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('remote_config_lock'))`;
      const target = await tx.remoteConfigVersion.findUnique({ where: { id: versionId } });
      if (!target) throw new NotFoundException('Configuration version not found');
      const payload = this.mergeWithDefaults(target.configPayload);
      await this.validatePayloadRules(payload, tx);

      const previousPublished = await tx.remoteConfigVersion.findFirst({
        where: { status: 'PUBLISHED' },
        orderBy: { versionNumber: 'desc' },
      });

      if (previousPublished && previousPublished.id !== target.id) {
        await tx.remoteConfigVersion.update({
          where: { id: previousPublished.id },
          data: { status: 'ARCHIVED' },
        });
      }

      const published = await tx.remoteConfigVersion.update({
        where: { id: target.id },
        data: {
          status: 'PUBLISHED',
          configPayload: payload as unknown as Prisma.InputJsonValue,
          publishedByUserId: actor.id,
          publishedAt: new Date(),
        },
      });

      await this.audit.record(
        {
          actorUserId: actor.id,
          actorRole: actor.role,
          actionType: 'REMOTE_CONFIG_PUBLISH',
          targetResource: 'remote_config_version',
          targetId: published.id,
          previousValues: previousPublished
            ? { versionNumber: previousPublished.versionNumber, featureFlags: (previousPublished.configPayload as Record<string, unknown>)['featureFlags'] }
            : null,
          updatedValues: { versionNumber: published.versionNumber, featureFlags: payload.featureFlags },
          result: 'SUCCESS',
          requestId,
        },
        tx,
      );

      return published;
    });

    this.invalidateCache();
    return result;
  }

  async restoreVersion(actor: User, versionId: string, requestId: string) {
    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('remote_config_lock'))`;
      const source = await tx.remoteConfigVersion.findUnique({ where: { id: versionId } });
      if (!source) throw new NotFoundException('Source configuration version not found');
      const payload = this.mergeWithDefaults(source.configPayload);
      await this.validatePayloadRules(payload, tx);

      const previousPublished = await tx.remoteConfigVersion.findFirst({
        where: { status: 'PUBLISHED' },
        orderBy: { versionNumber: 'desc' },
      });

      if (previousPublished) {
        await tx.remoteConfigVersion.update({
          where: { id: previousPublished.id },
          data: { status: 'ARCHIVED' },
        });
      }

      const maxRow = await tx.remoteConfigVersion.findFirst({
        orderBy: { versionNumber: 'desc' },
        select: { versionNumber: true },
      });
      const nextVersion = (maxRow?.versionNumber ?? 0) + 1;

      const restored = await tx.remoteConfigVersion.create({
        data: {
          versionNumber: nextVersion,
          status: 'PUBLISHED',
          configPayload: payload as unknown as Prisma.InputJsonValue,
          changeSummary: `Restored from v${source.versionNumber}`,
          createdByUserId: actor.id,
          publishedByUserId: actor.id,
          publishedAt: new Date(),
          restoredFromVersionId: source.id,
        },
      });

      await this.audit.record(
        {
          actorUserId: actor.id,
          actorRole: actor.role,
          actionType: 'REMOTE_CONFIG_RESTORE',
          targetResource: 'remote_config_version',
          targetId: restored.id,
          previousValues: previousPublished ? { versionNumber: previousPublished.versionNumber } : null,
          updatedValues: {
            versionNumber: restored.versionNumber,
            restoredFromVersionNumber: source.versionNumber,
          },
          result: 'SUCCESS',
          requestId,
        },
        tx,
      );

      return restored;
    });

    this.invalidateCache();
    return result;
  }

  private async publishSectionUpdate(
    actor: User,
    requestId: string,
    opts: {
      actionType: string;
      changeSummary: string;
      transform: (current: RemoteConfigPayload) => {
        nextPayload: RemoteConfigPayload;
        previousAudit: unknown;
        updatedAudit: unknown;
      };
    },
  ) {
    const published = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('remote_config_lock'))`;
      const previousPublished = await tx.remoteConfigVersion.findFirst({
        where: { status: 'PUBLISHED' },
        orderBy: { versionNumber: 'desc' },
      });
      const currentPayload = this.mergeWithDefaults(previousPublished?.configPayload);
      const { nextPayload, previousAudit, updatedAudit } = opts.transform(currentPayload);
      await this.validatePayloadRules(nextPayload, tx);

      if (previousPublished) {
        await tx.remoteConfigVersion.update({
          where: { id: previousPublished.id },
          data: { status: 'ARCHIVED' },
        });
      }
      const maxRow = await tx.remoteConfigVersion.findFirst({
        orderBy: { versionNumber: 'desc' },
        select: { versionNumber: true },
      });
      const nextVersion = (maxRow?.versionNumber ?? 0) + 1;
      const created = await tx.remoteConfigVersion.create({
        data: {
          versionNumber: nextVersion,
          status: 'PUBLISHED',
          configPayload: nextPayload as unknown as Prisma.InputJsonValue,
          changeSummary: opts.changeSummary,
          createdByUserId: actor.id,
          publishedByUserId: actor.id,
          publishedAt: new Date(),
        },
      });

      await this.audit.record(
        {
          actorUserId: actor.id,
          actorRole: actor.role,
          actionType: opts.actionType,
          targetResource: 'remote_config_version',
          targetId: created.id,
          previousValues: previousAudit as Prisma.InputJsonValue,
          updatedValues: updatedAudit as Prisma.InputJsonValue,
          result: 'SUCCESS',
          requestId,
        },
        tx,
      );
      return { created, nextPayload };
    });

    this.invalidateCache();
    return published;
  }

  async updateAppUpdates(actor: User, dto: UpdateAppUpdatesDto, requestId: string) {
    const { created } = await this.publishSectionUpdate(actor, requestId, {
      actionType: 'APP_UPDATES_PUBLISH',
      changeSummary: dto.changeSummary?.trim() || 'App update policy changed',
      transform: (current) => ({
        nextPayload: { ...current, appUpdates: dto.appUpdates },
        previousAudit: current.appUpdates,
        updatedAudit: dto.appUpdates,
      }),
    });
    return created;
  }

  // ---- Dedicated Super Admin Homepage Section APIs ----

  async getAdminHomepageOverview() {
    const active = await this.getActivePublished();
    const { payload } = active;
    const featuredCourses = payload.featuredCourseIds.length > 0
      ? await this.prisma.course.findMany({
          where: { id: { in: payload.featuredCourseIds } },
          select: {
            id: true,
            title: true,
            slug: true,
            publicationStatus: true,
            visibility: true,
            priceMinor: true,
            originalPriceMinor: true,
            isFeatured: true,
            isNew: true,
          },
        })
      : [];
    const byId = new Map(featuredCourses.map((c) => [c.id, c]));

    return {
      versionNumber: active.versionNumber,
      publishedAt: active.publishedAt,
      banners: [...payload.banners].sort((a, b) => a.order - b.order),
      homeCategories: [...payload.homeCategories].sort((a, b) => a.order - b.order),
      featuredCourseIds: payload.featuredCourseIds,
      featuredCourses: payload.featuredCourseIds
        .map((id) => byId.get(id))
        .filter((c): c is NonNullable<typeof c> => Boolean(c)),
      testimonials: [...payload.testimonials].sort((a, b) => a.order - b.order),
      socialLinks: payload.socialLinks,
    };
  }

  async replaceBanners(actor: User, dto: ReplaceBannersDto, requestId: string) {
    const normalized = dto.banners.map((b) => this.normalizeBanner(b));
    const { created, nextPayload } = await this.publishSectionUpdate(actor, requestId, {
      actionType: 'HOMEPAGE_BANNERS_UPDATE',
      changeSummary: dto.changeSummary?.trim() || 'Homepage banners updated',
      transform: (current) => ({
        nextPayload: { ...current, banners: normalized },
        previousAudit: { count: current.banners.length },
        updatedAudit: { count: normalized.length, bannerIds: normalized.map((b) => b.id) },
      }),
    });
    return {
      versionNumber: created.versionNumber,
      publishedAt: created.publishedAt,
      banners: nextPayload.banners,
    };
  }

  async createBanner(actor: User, dto: CreateBannerDto, requestId: string) {
    const bannerId = dto.id?.trim() || `banner_${randomUUID().slice(0, 8)}`;
    const { created, nextPayload } = await this.publishSectionUpdate(actor, requestId, {
      actionType: 'HOMEPAGE_BANNER_CREATE',
      changeSummary: dto.changeSummary?.trim() || `Added homepage banner ${bannerId}`,
      transform: (current) => {
        if (current.banners.some((b) => b.id === bannerId)) {
          throw new BadRequestException(`Banner with id "${bannerId}" already exists`);
        }
        const nextBanner = this.normalizeBanner({
          ...dto,
          id: bannerId,
          order: dto.order ?? current.banners.length,
        });
        return {
          nextPayload: { ...current, banners: [...current.banners, nextBanner] },
          previousAudit: null,
          updatedAudit: nextBanner,
        };
      },
    });
    return {
      versionNumber: created.versionNumber,
      banner: nextPayload.banners.find((b) => b.id === bannerId),
    };
  }

  async updateBanner(actor: User, bannerId: string, dto: UpdateBannerDto, requestId: string) {
    const { created, nextPayload } = await this.publishSectionUpdate(actor, requestId, {
      actionType: 'HOMEPAGE_BANNER_UPDATE',
      changeSummary: dto.changeSummary?.trim() || `Updated homepage banner ${bannerId}`,
      transform: (current) => {
        const idx = current.banners.findIndex((b) => b.id === bannerId);
        if (idx === -1) throw new NotFoundException('Homepage banner not found');
        const existing = current.banners[idx]!;
        const updatedBanner = this.normalizeBanner({
          ...existing,
          ...dto,
          id: bannerId,
          subtitle: dto.description ?? dto.subtitle ?? existing.subtitle,
          description: dto.description ?? dto.subtitle ?? existing.description,
        });
        const nextBanners = [...current.banners];
        nextBanners[idx] = updatedBanner;
        return {
          nextPayload: { ...current, banners: nextBanners },
          previousAudit: existing,
          updatedAudit: updatedBanner,
        };
      },
    });
    return {
      versionNumber: created.versionNumber,
      banner: nextPayload.banners.find((b) => b.id === bannerId),
    };
  }

  async deleteBanner(actor: User, bannerId: string, requestId: string) {
    const { created, nextPayload } = await this.publishSectionUpdate(actor, requestId, {
      actionType: 'HOMEPAGE_BANNER_DELETE',
      changeSummary: `Deleted homepage banner ${bannerId}`,
      transform: (current) => {
        const existing = current.banners.find((b) => b.id === bannerId);
        if (!existing) throw new NotFoundException('Homepage banner not found');
        return {
          nextPayload: {
            ...current,
            banners: current.banners.filter((b) => b.id !== bannerId),
          },
          previousAudit: existing,
          updatedAudit: { deletedId: bannerId },
        };
      },
    });
    return {
      versionNumber: created.versionNumber,
      deletedId: bannerId,
      banners: nextPayload.banners,
    };
  }

  async replaceHomeCategories(actor: User, dto: ReplaceHomeCategoriesDto, requestId: string) {
    const nextCategories: HomeCategory[] = dto.homeCategories.map((c) => ({
      id: c.id.trim(),
      title: c.title.trim(),
      subtitle: c.subtitle.trim(),
      route: c.route.trim(),
      iconKey: c.iconKey.trim(),
      order: c.order,
      visible: c.visible,
    }));
    const { created, nextPayload } = await this.publishSectionUpdate(actor, requestId, {
      actionType: 'HOMEPAGE_CATEGORIES_UPDATE',
      changeSummary: dto.changeSummary?.trim() || 'Homepage categories updated',
      transform: (current) => ({
        nextPayload: { ...current, homeCategories: nextCategories },
        previousAudit: { count: current.homeCategories.length },
        updatedAudit: { count: nextCategories.length, ids: nextCategories.map((c) => c.id) },
      }),
    });
    return {
      versionNumber: created.versionNumber,
      publishedAt: created.publishedAt,
      homeCategories: nextPayload.homeCategories,
    };
  }

  async updateFeaturedCourses(actor: User, dto: UpdateFeaturedCoursesDto, requestId: string) {
    const { created, nextPayload } = await this.publishSectionUpdate(actor, requestId, {
      actionType: 'HOMEPAGE_FEATURED_COURSES_UPDATE',
      changeSummary: dto.changeSummary?.trim() || 'Homepage featured courses updated',
      transform: (current) => ({
        nextPayload: { ...current, featuredCourseIds: dto.featuredCourseIds },
        previousAudit: { featuredCourseIds: current.featuredCourseIds },
        updatedAudit: { featuredCourseIds: dto.featuredCourseIds },
      }),
    });
    return {
      versionNumber: created.versionNumber,
      publishedAt: created.publishedAt,
      featuredCourseIds: nextPayload.featuredCourseIds,
    };
  }

  async replaceTestimonials(actor: User, dto: ReplaceTestimonialsDto, requestId: string) {
    const normalized = dto.testimonials.map((t) => this.normalizeTestimonial(t));
    const { created, nextPayload } = await this.publishSectionUpdate(actor, requestId, {
      actionType: 'HOMEPAGE_TESTIMONIALS_UPDATE',
      changeSummary: dto.changeSummary?.trim() || 'Homepage testimonials updated',
      transform: (current) => ({
        nextPayload: { ...current, testimonials: normalized },
        previousAudit: { count: current.testimonials.length },
        updatedAudit: { count: normalized.length, ids: normalized.map((t) => t.id) },
      }),
    });
    return {
      versionNumber: created.versionNumber,
      publishedAt: created.publishedAt,
      testimonials: nextPayload.testimonials,
    };
  }

  async createTestimonial(actor: User, dto: CreateTestimonialDto, requestId: string) {
    const testimonialId = dto.id?.trim() || `testimonial_${randomUUID().slice(0, 8)}`;
    const { created, nextPayload } = await this.publishSectionUpdate(actor, requestId, {
      actionType: 'HOMEPAGE_TESTIMONIAL_CREATE',
      changeSummary: dto.changeSummary?.trim() || `Added testimonial ${testimonialId}`,
      transform: (current) => {
        if (current.testimonials.some((t) => t.id === testimonialId)) {
          throw new BadRequestException(`Testimonial with id "${testimonialId}" already exists`);
        }
        const nextItem = this.normalizeTestimonial({
          ...dto,
          id: testimonialId,
          order: dto.order ?? current.testimonials.length,
        });
        return {
          nextPayload: { ...current, testimonials: [...current.testimonials, nextItem] },
          previousAudit: null,
          updatedAudit: { id: nextItem.id, rating: nextItem.rating, active: nextItem.active, consentGiven: nextItem.consentGiven },
        };
      },
    });
    return {
      versionNumber: created.versionNumber,
      testimonial: nextPayload.testimonials.find((t) => t.id === testimonialId),
    };
  }

  async updateTestimonial(
    actor: User,
    testimonialId: string,
    dto: UpdateTestimonialDto,
    requestId: string,
  ) {
    const { created, nextPayload } = await this.publishSectionUpdate(actor, requestId, {
      actionType: 'HOMEPAGE_TESTIMONIAL_UPDATE',
      changeSummary: dto.changeSummary?.trim() || `Updated testimonial ${testimonialId}`,
      transform: (current) => {
        const idx = current.testimonials.findIndex((t) => t.id === testimonialId);
        if (idx === -1) throw new NotFoundException('Testimonial not found');
        const existing = current.testimonials[idx]!;
        const updatedItem = this.normalizeTestimonial({
          ...existing,
          ...dto,
          id: testimonialId,
          quote: dto.testimonial ?? dto.quote ?? existing.quote,
          avatarUrl: dto.photoUrl ?? dto.avatarUrl ?? existing.avatarUrl,
        });
        const nextItems = [...current.testimonials];
        nextItems[idx] = updatedItem;
        return {
          nextPayload: { ...current, testimonials: nextItems },
          previousAudit: { id: existing.id, active: existing.active, order: existing.order },
          updatedAudit: { id: updatedItem.id, active: updatedItem.active, order: updatedItem.order, consentGiven: updatedItem.consentGiven },
        };
      },
    });
    return {
      versionNumber: created.versionNumber,
      testimonial: nextPayload.testimonials.find((t) => t.id === testimonialId),
    };
  }

  async deleteTestimonial(actor: User, testimonialId: string, requestId: string) {
    const { created, nextPayload } = await this.publishSectionUpdate(actor, requestId, {
      actionType: 'HOMEPAGE_TESTIMONIAL_DELETE',
      changeSummary: `Deleted testimonial ${testimonialId}`,
      transform: (current) => {
        const existing = current.testimonials.find((t) => t.id === testimonialId);
        if (!existing) throw new NotFoundException('Testimonial not found');
        return {
          nextPayload: {
            ...current,
            testimonials: current.testimonials.filter((t) => t.id !== testimonialId),
          },
          previousAudit: { id: existing.id },
          updatedAudit: { deletedId: testimonialId },
        };
      },
    });
    return {
      versionNumber: created.versionNumber,
      deletedId: testimonialId,
      testimonials: nextPayload.testimonials,
    };
  }

  async updateSocialLinks(actor: User, dto: UpdateSocialLinksDto, requestId: string) {
    const { created, nextPayload } = await this.publishSectionUpdate(actor, requestId, {
      actionType: 'HOMEPAGE_SOCIAL_LINKS_UPDATE',
      changeSummary: dto.changeSummary?.trim() || 'Homepage social links updated',
      transform: (current) => {
        const nextLinks = this.normalizeSocialLinks({
          instagramUrl: dto.instagramUrl ?? current.socialLinks.instagramUrl,
          youtubeUrl: dto.youtubeUrl ?? current.socialLinks.youtubeUrl,
          facebookUrl: dto.facebookUrl ?? current.socialLinks.facebookUrl,
          websiteUrl: dto.websiteUrl ?? current.socialLinks.websiteUrl,
        });
        return {
          nextPayload: { ...current, socialLinks: nextLinks },
          previousAudit: current.socialLinks,
          updatedAudit: nextLinks,
        };
      },
    });
    return {
      versionNumber: created.versionNumber,
      publishedAt: created.publishedAt,
      socialLinks: nextPayload.socialLinks,
    };
  }
}
