import { createHash } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import type { NotificationPlatform, Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../database/prisma.service.js';
import type { RegisterDeviceTokenDto, UnregisterDeviceTokenDto } from './notifications.dto.js';

export interface SanitizedNotificationDevice {
  id: string;
  platform: NotificationPlatform;
  notificationsEnabled: boolean;
  appVersion: string | null;
  deviceLabel: string | null;
  isActive: boolean;
  registeredAt: Date;
  lastSeenAt: Date;
  tokenRefreshedAt: Date | null;
  isCurrentSession: boolean;
}

@Injectable()
export class NotificationDevicesService {
  private readonly logger = new Logger(NotificationDevicesService.name);

  constructor(private readonly prisma: PrismaService) {}

  hashToken(rawToken: string): string {
    return createHash('sha256').update(rawToken.trim()).digest('hex');
  }

  private normalizePlatform(raw: string): NotificationPlatform {
    return raw.trim().toUpperCase() === 'IOS' ? 'IOS' : 'ANDROID';
  }

  async registerDevice(
    userId: string,
    sessionId: string,
    dto: RegisterDeviceTokenDto,
  ): Promise<SanitizedNotificationDevice> {
    const normalizedToken = dto.token.trim();
    const tokenHash = this.hashToken(normalizedToken);
    const platform = this.normalizePlatform(dto.platform);
    const notificationsEnabled = dto.notificationsEnabled ?? true;
    const now = new Date();

    const record = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`notif-session:${sessionId}`}, 0))`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`notif-device:${tokenHash}`}, 0))`;

      const existing = await tx.notificationDevice.findUnique({
        where: { tokenHash },
      });

      const retired = await tx.notificationDevice.updateMany({
        where: { userId, sessionId, platform, isActive: true, tokenHash: { not: tokenHash } },
        data: { isActive: false, invalidatedAt: now, invalidationReason: 'TOKEN_ROTATED' },
      });
      const isActive = notificationsEnabled;
      const upserted = existing
        ? await tx.notificationDevice.update({
            where: { id: existing.id },
            data: {
              userId,
              sessionId,
              token: normalizedToken,
              platform,
              notificationsEnabled,
              appVersion: dto.appVersion ?? existing.appVersion,
              deviceLabel: dto.deviceLabel ?? existing.deviceLabel,
              isActive,
              lastSeenAt: now,
              tokenRefreshedAt: retired.count || existing.userId !== userId ? now : existing.tokenRefreshedAt,
              invalidatedAt: isActive ? null : now,
              invalidationReason: isActive ? null : 'CONSENT_DISABLED',
            },
          })
        : await tx.notificationDevice.create({
            data: {
              userId,
              sessionId,
              tokenHash,
              token: normalizedToken,
              platform,
              notificationsEnabled,
              appVersion: dto.appVersion ?? null,
              deviceLabel: dto.deviceLabel ?? null,
              isActive,
              registeredAt: now,
              tokenRefreshedAt: retired.count ? now : null,
              lastSeenAt: now,
              invalidatedAt: isActive ? null : now,
              invalidationReason: isActive ? null : 'CONSENT_DISABLED',
            },
          });

      // Keep user_profiles.notifications_enabled aligned with explicit consent on device sync.
      await tx.userProfile.updateMany({
        where: { userId },
        data: { notificationsEnabled },
      });

      return upserted;
    });

    this.logger.log(
      JSON.stringify({
        event: 'notification_device_registered',
        deviceId: record.id,
        userId,
        platform: record.platform,
        isActive: record.isActive,
      }),
    );

    return {
      id: record.id,
      platform: record.platform,
      notificationsEnabled: record.notificationsEnabled,
      appVersion: record.appVersion,
      deviceLabel: record.deviceLabel,
      isActive: record.isActive,
      registeredAt: record.registeredAt,
      lastSeenAt: record.lastSeenAt,
      tokenRefreshedAt: record.tokenRefreshedAt,
      isCurrentSession: record.sessionId === sessionId,
    };
  }

  async unregisterDeviceByToken(
    userId: string,
    sessionId: string,
    dto: UnregisterDeviceTokenDto,
  ): Promise<{ unregistered: boolean }> {
    const tokenHash = this.hashToken(dto.token);
    const now = new Date();
    const res = await this.prisma.notificationDevice.updateMany({
      where: {
        userId,
        sessionId,
        tokenHash,
        isActive: true,
      },
      data: {
        isActive: false,
        notificationsEnabled: false,
        invalidatedAt: now,
        invalidationReason: 'USER_UNREGISTERED',
      },
    });

    if (res.count > 0) {
      this.logger.log(
        JSON.stringify({
          event: 'notification_device_unregistered',
          userId,
          count: res.count,
        }),
      );
    }

    return { unregistered: res.count > 0 };
  }

  async unregisterDevicesForSession(
    sessionId: string,
    reason = 'LOGOUT',
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<number> {
    if (typeof db.notificationDevice?.updateMany !== 'function') return 0;
    const now = new Date();
    const res = await db.notificationDevice.updateMany({
      where: { sessionId, isActive: true },
      data: {
        isActive: false,
        invalidatedAt: now,
        invalidationReason: reason.slice(0, 120),
      },
    });
    return res.count;
  }

  async unregisterDevicesForUser(
    userId: string,
    reason = 'SESSION_REVOKED',
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<number> {
    if (typeof db.notificationDevice?.updateMany !== 'function') return 0;
    const now = new Date();
    const res = await db.notificationDevice.updateMany({
      where: { userId, isActive: true },
      data: {
        isActive: false,
        invalidatedAt: now,
        invalidationReason: reason.slice(0, 120),
      },
    });
    return res.count;
  }

  async markInvalidDeviceTokens(deviceIds: string[], reason: string): Promise<number> {
    if (deviceIds.length === 0) return 0;
    const now = new Date();
    const res = await this.prisma.notificationDevice.updateMany({
      where: { id: { in: deviceIds }, isActive: true },
      data: {
        isActive: false,
        invalidatedAt: now,
        invalidationReason: reason.slice(0, 120),
      },
    });
    return res.count;
  }

  async listMyDevices(userId: string, currentSessionId: string): Promise<SanitizedNotificationDevice[]> {
    const rows = await this.prisma.notificationDevice.findMany({
      where: { userId },
      orderBy: [{ isActive: 'desc' }, { lastSeenAt: 'desc' }],
      take: 20,
      select: {
        id: true,
        sessionId: true,
        platform: true,
        notificationsEnabled: true,
        appVersion: true,
        deviceLabel: true,
        isActive: true,
        registeredAt: true,
        lastSeenAt: true,
        tokenRefreshedAt: true,
      },
    });

    return rows.map((r) => ({
      id: r.id,
      platform: r.platform,
      notificationsEnabled: r.notificationsEnabled,
      appVersion: r.appVersion,
      deviceLabel: r.deviceLabel,
      isActive: r.isActive,
      registeredAt: r.registeredAt,
      lastSeenAt: r.lastSeenAt,
      tokenRefreshedAt: r.tokenRefreshedAt,
      isCurrentSession: r.sessionId === currentSessionId,
    }));
  }
}
