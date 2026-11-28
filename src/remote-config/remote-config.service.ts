import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma, User } from '../generated/prisma/client.js';
import { PrismaService } from '../database/prisma.service.js';
import { AuditService } from '../admin/audit.service.js';
import {
  compareSemver,
  DEFAULT_REMOTE_CONFIG,
  type AppConfigQueryDto,
  type RemoteConfigPayload,
  type SaveRemoteConfigDraftDto,
  type UpdateAppUpdatesDto,
} from './remote-config.dto.js';

const CACHE_TTL_MS = 15_000;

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

  private mergeWithDefaults(raw: unknown): RemoteConfigPayload {
    const obj = typeof raw === 'object' && raw !== null ? (raw as Partial<RemoteConfigPayload>) : {};
    return {
      banners: Array.isArray(obj.banners) ? obj.banners : DEFAULT_REMOTE_CONFIG.banners,
      announcements: Array.isArray(obj.announcements)
        ? obj.announcements
        : DEFAULT_REMOTE_CONFIG.announcements,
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

  private validatePayloadRules(payload: RemoteConfigPayload): void {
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

  async getPublicAppConfig(query: AppConfigQueryDto) {
    const active = await this.getActivePublished();
    const { payload } = active;
    const platform = query.platform === 'ios' ? 'ios' : 'android';
    const platformUpdate = payload.appUpdates[platform];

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

    return {
      versionNumber: active.versionNumber,
      publishedAt: active.publishedAt,
      refreshIntervalSeconds: 300,
      banners: [...payload.banners]
        .filter((b) => b.active)
        .sort((a, b) => a.order - b.order),
      announcements: payload.announcements.filter((a) => a.active),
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
    this.validatePayloadRules(payload);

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
      this.validatePayloadRules(payload);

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
      this.validatePayloadRules(payload);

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

  async updateAppUpdates(actor: User, dto: UpdateAppUpdatesDto, requestId: string) {
    const active = await this.getActivePublished();
    const mergedPayload: RemoteConfigPayload = {
      ...active.payload,
      appUpdates: dto.appUpdates,
    };
    this.validatePayloadRules(mergedPayload);

    const published = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('remote_config_lock'))`;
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
      const created = await tx.remoteConfigVersion.create({
        data: {
          versionNumber: nextVersion,
          status: 'PUBLISHED',
          configPayload: mergedPayload as unknown as Prisma.InputJsonValue,
          changeSummary: dto.changeSummary?.trim() || 'App update policy changed',
          createdByUserId: actor.id,
          publishedByUserId: actor.id,
          publishedAt: new Date(),
        },
      });

      await this.audit.record(
        {
          actorUserId: actor.id,
          actorRole: actor.role,
          actionType: 'APP_UPDATES_PUBLISH',
          targetResource: 'remote_config_version',
          targetId: created.id,
          previousValues: active.payload.appUpdates,
          updatedValues: mergedPayload.appUpdates,
          result: 'SUCCESS',
          requestId,
        },
        tx,
      );
      return created;
    });

    this.invalidateCache();
    return published;
  }
}
