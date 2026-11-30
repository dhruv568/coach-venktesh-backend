import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import {
  NotificationAudienceType,
  NotificationCampaignStatus,
  NotificationCategory,
  NotificationDeliveryStatus,
  NotificationJobStatus,
  NotificationPlatform,
  type Prisma,
  type User,
} from '../generated/prisma/client.js';
import { PrismaService } from '../database/prisma.service.js';
import { AuditService } from '../admin/audit.service.js';
import { maskPhone } from '../auth/permissions.js';
import {
  classifyFirebaseError,
  FirebaseAdminService,
  type FirebaseSendMessage,
} from './firebase-admin.service.js';
import { NotificationDevicesService } from './notification-devices.service.js';
import type {
  AdminNotificationCampaignInputDto,
  AdminNotificationsQueryDto,
  UserNotificationFeedQueryDto,
} from './notifications.dto.js';

const ACCOUNT_SPECIFIC_CATEGORIES = new Set<NotificationCategory>([
  'BOOKING_CONFIRMATION',
  'BOOKING_REMINDER',
  'BOOKING_RESCHEDULED',
  'BOOKING_CANCELLED',
  'SELECTED_USERS',
  'SUPPORT_CHAT_REPLY',
]);

const ROUTE_ALLOWLIST_REGEX =
  /^\/(home(\/(live(\/[a-zA-Z0-9_-]{1,64})?|notifications|courses?|service\/[a-zA-Z0-9_-]{1,64}|course\/[a-zA-Z0-9_-]{1,64}|session\/[a-zA-Z0-9_-]{1,64}))?|courses(\/(learning|course\/[a-zA-Z0-9_-]{1,64}(\/lessons(\/[a-zA-Z0-9_-]{1,64})?)?))?|bookings(\/(services(\/[a-zA-Z0-9_-]{1,64})?|confirmation\/[a-zA-Z0-9_-]{1,64}|details\/[a-zA-Z0-9_-]{1,64}))?|profile(\/(settings|schedule|info\/(about|help|privacy|terms)))?|purchases(\/[a-zA-Z0-9_-]{1,64})?|chat)$/;

const SENSITIVE_TEXT_PATTERN =
  /(-----BEGIN|rzp_live_|rzp_test_|zoomStartUrl|zak=|Bearer\s+[A-Za-z0-9._-]{16,})/i;

interface TargetDevice {
  id: string;
  userId: string;
  token: string;
  platform: NotificationPlatform;
}

export interface EnqueueSystemCampaignInput {
  category: NotificationCategory;
  audienceType: NotificationAudienceType;
  entityType?: 'COURSE' | 'LIVE_SESSION' | 'BOOKING' | 'CHAT_CONVERSATION' | null;
  entityId?: string | null;
  userIds?: string[];
  title: string;
  body: string;
  channelId?: 'live_classes' | 'courses' | 'bookings' | 'announcements';
  route?: string | null;
  dataPayload?: Record<string, string>;
  scheduledFor?: Date | null;
  idempotencyKey: string;
  createdByUserId?: string | null;
}

@Injectable()
export class NotificationDispatcherService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(NotificationDispatcherService.name);
  private readonly workerId = `worker-${randomUUID().slice(0, 8)}`;
  private workerTimer: ReturnType<typeof setInterval> | null = null;
  private tickRunning = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly firebaseAdmin: FirebaseAdminService,
    private readonly devices: NotificationDevicesService,
    private readonly audit: AuditService,
  ) {}

  onModuleInit(): void {
    if (process.env['NODE_ENV'] !== 'test') {
      this.startWorker();
    }
  }

  onModuleDestroy(): void {
    this.stopWorker();
  }

  startWorker(intervalMs = 15_000): void {
    if (this.workerTimer) return;
    this.workerTimer = setInterval(() => {
      void this.runWorkerTick();
    }, intervalMs);
    this.workerTimer.unref?.();
  }

  stopWorker(): void {
    if (this.workerTimer) {
      clearInterval(this.workerTimer);
      this.workerTimer = null;
    }
  }

  defaultChannelForCategory(
    category: NotificationCategory,
  ): 'live_classes' | 'courses' | 'bookings' | 'announcements' {
    switch (category) {
      case 'LIVE_SESSION_ANNOUNCEMENT':
      case 'LIVE_SESSION_REMINDER':
      case 'LIVE_SESSION_RESCHEDULED':
      case 'LIVE_SESSION_CANCELLED':
        return 'live_classes';
      case 'COURSE_UPDATE':
      case 'NEW_COURSE_ANNOUNCEMENT':
        return 'courses';
      case 'BOOKING_CONFIRMATION':
      case 'BOOKING_REMINDER':
      case 'BOOKING_RESCHEDULED':
      case 'BOOKING_CANCELLED':
        return 'bookings';
      case 'GENERAL_ANNOUNCEMENT':
      case 'SELECTED_USERS':
      default:
        return 'announcements';
    }
  }

  validateAndNormalizeRoute(
    category: NotificationCategory,
    entityType?: string | null,
    entityId?: string | null,
    explicitRoute?: string | null,
  ): string {
    if (explicitRoute && explicitRoute.trim().length > 0) {
      const trimmed = explicitRoute.trim();
      if (trimmed.includes('..') || trimmed.includes('//') || !ROUTE_ALLOWLIST_REGEX.test(trimmed)) {
        throw new BadRequestException('Notification route must be an approved internal app route');
      }
      return trimmed;
    }

    if (entityType === 'LIVE_SESSION' && entityId) return `/home/live/${entityId}`;
    if (entityType === 'COURSE' && entityId) return `/courses/course/${entityId}`;
    if (entityType === 'BOOKING' && entityId) return `/bookings/details/${entityId}`;
    if (entityType === 'CHAT_CONVERSATION') return '/chat';

    switch (category) {
      case 'LIVE_SESSION_ANNOUNCEMENT':
      case 'LIVE_SESSION_REMINDER':
      case 'LIVE_SESSION_RESCHEDULED':
      case 'LIVE_SESSION_CANCELLED':
        return '/home/live';
      case 'COURSE_UPDATE':
      case 'NEW_COURSE_ANNOUNCEMENT':
        return '/courses';
      case 'BOOKING_CONFIRMATION':
      case 'BOOKING_REMINDER':
      case 'BOOKING_RESCHEDULED':
      case 'BOOKING_CANCELLED':
        return '/bookings';
      case 'SUPPORT_CHAT_REPLY':
        return '/chat';
      default:
        return '/home/notifications';
    }
  }

  private assertSafeCopy(title: string, body: string): { title: string; body: string } {
    const cleanTitle = title.trim();
    const cleanBody = body.trim();
    if (SENSITIVE_TEXT_PATTERN.test(cleanTitle) || SENSITIVE_TEXT_PATTERN.test(cleanBody)) {
      throw new BadRequestException(
        'Notification title and body must not contain credentials, secrets, or meeting host tokens',
      );
    }
    return {
      title: cleanTitle.slice(0, 120),
      body: cleanBody.slice(0, 500),
    };
  }

  private normalizeDataPayload(raw: Record<string, unknown>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (v === null || v === undefined) continue;
      if (/(token|secret|password|passcode|phone|email|otp|startUrl|privateKey)/i.test(k)) {
        continue;
      }
      const str = typeof v === 'string' ? v : String(v);
      if (str.length > 0) {
        out[k] = str.slice(0, 300);
      }
    }
    return out;
  }

  private async resolveAudience(
    input: {
      audienceType: NotificationAudienceType;
      entityType?: string | null;
      entityId?: string | null;
      userIds?: string[];
    },
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<{
    targetUserIds: string[];
    devices: TargetDevice[];
    entitySummary: string | null;
  }> {
    const now = new Date();
    let targetUserIds: string[] = [];
    let entitySummary: string | null = null;

    switch (input.audienceType) {
      case 'ALL_OPTED_IN': {
        const users = await db.user.findMany({
          where: {
            status: 'ACTIVE',
            notificationDevices: {
              some: {
                isActive: true,
                notificationsEnabled: true,
                OR: [
                  { sessionId: null },
                  { session: { is: { revokedAt: null, expiresAt: { gt: now } } } },
                ],
              },
            },
          },
          select: { id: true },
        });
        targetUserIds = users.map((u) => u.id);
        entitySummary = 'All opted-in active users with registered devices';
        break;
      }
      case 'COURSE_ENROLLED': {
        if (!input.entityId) {
          throw new BadRequestException('entityId (courseId) is required for COURSE_ENROLLED audience');
        }
        const course = await db.course.findUnique({
          where: { id: input.entityId },
          select: { id: true, title: true },
        });
        if (!course) throw new NotFoundException('Target course not found');
        entitySummary = `Course: ${course.title}`;
        const enrollments = await db.enrollment.findMany({
          where: {
            courseId: course.id,
            enrollmentStatus: 'ACTIVE',
            user: { status: 'ACTIVE' },
          },
          select: { userId: true },
        });
        targetUserIds = Array.from(new Set(enrollments.map((e) => e.userId)));
        break;
      }
      case 'LIVE_SESSION_REGISTERED': {
        if (!input.entityId) {
          throw new BadRequestException('entityId (sessionId) is required for LIVE_SESSION_REGISTERED');
        }
        const session = await db.liveSession.findUnique({
          where: { id: input.entityId },
          select: { id: true, title: true },
        });
        if (!session) throw new NotFoundException('Target live session not found');
        entitySummary = `Live Class (Registered): ${session.title}`;
        const regs = await db.liveSessionRegistration.findMany({
          where: {
            sessionId: session.id,
            status: 'REGISTERED',
            user: { status: 'ACTIVE' },
          },
          select: { userId: true },
        });
        targetUserIds = Array.from(new Set(regs.map((r) => r.userId)));
        break;
      }
      case 'LIVE_SESSION_ELIGIBLE': {
        if (!input.entityId) {
          throw new BadRequestException('entityId (sessionId) is required for LIVE_SESSION_ELIGIBLE');
        }
        const session = await db.liveSession.findUnique({
          where: { id: input.entityId },
          select: { id: true, title: true, accessType: true, courseId: true },
        });
        if (!session) throw new NotFoundException('Target live session not found');
        entitySummary = `Live Class (Eligible · ${session.accessType}): ${session.title}`;

        const explicit = await db.liveSessionParticipant.findMany({
          where: { sessionId: session.id, user: { status: 'ACTIVE' } },
          select: { userId: true },
        });
        const idSet = new Set(explicit.map((p) => p.userId));

        if (session.accessType === 'FREE') {
          const optedIn = await db.user.findMany({
            where: {
              status: 'ACTIVE',
              notificationDevices: {
                some: {
                  isActive: true,
                  notificationsEnabled: true,
                  OR: [
                    { sessionId: null },
                    { session: { is: { revokedAt: null, expiresAt: { gt: now } } } },
                  ],
                },
              },
            },
            select: { id: true },
          });
          for (const u of optedIn) idSet.add(u.id);
        } else if (session.accessType === 'ENROLLMENT_RESTRICTED' && session.courseId) {
          const enr = await db.enrollment.findMany({
            where: {
              courseId: session.courseId,
              enrollmentStatus: 'ACTIVE',
              user: { status: 'ACTIVE' },
            },
            select: { userId: true },
          });
          for (const e of enr) idSet.add(e.userId);
        } else if (session.accessType === 'PAID') {
          const paid = await db.paymentOrder.findMany({
            where: {
              liveSessionId: session.id,
              purpose: 'LIVE_SESSION',
              status: 'CAPTURED',
              user: { status: 'ACTIVE' },
            },
            select: { userId: true },
          });
          for (const o of paid) idSet.add(o.userId);
        }
        targetUserIds = Array.from(idSet);
        break;
      }
      case 'BOOKING_OWNER': {
        if (!input.entityId) {
          throw new BadRequestException('entityId (bookingId) is required for BOOKING_OWNER');
        }
        const booking = await db.booking.findUnique({
          where: { id: input.entityId },
          include: {
            service: { select: { title: true } },
            user: { select: { id: true, status: true } },
          },
        });
        if (!booking) throw new NotFoundException('Target booking not found');
        entitySummary = `Booking: ${booking.service.title}`;
        targetUserIds = booking.user.status === 'ACTIVE' ? [booking.userId] : [];
        break;
      }
      case 'SELECTED_USERS': {
        const unique = Array.from(new Set(input.userIds ?? []));
        if (unique.length === 0) {
          throw new BadRequestException('At least one userId is required for SELECTED_USERS audience');
        }
        const users = await db.user.findMany({
          where: { id: { in: unique } },
          select: { id: true, status: true },
        });
        if (users.length !== unique.length) {
          throw new BadRequestException('One or more selected user IDs do not exist');
        }
        targetUserIds = users.filter((u) => u.status === 'ACTIVE').map((u) => u.id);
        entitySummary = `Selected users (${targetUserIds.length} active)`;
        break;
      }
    }

    if (targetUserIds.length === 0) {
      return { targetUserIds: [], devices: [], entitySummary };
    }

    const devices = await db.notificationDevice.findMany({
      where: {
        userId: { in: targetUserIds },
        isActive: true,
        notificationsEnabled: true,
        user: { status: 'ACTIVE' },
        OR: [
          { sessionId: null },
          { session: { is: { revokedAt: null, expiresAt: { gt: now } } } },
        ],
      },
      select: {
        id: true,
        userId: true,
        token: true,
        platform: true,
      },
    });

    return { targetUserIds, devices, entitySummary };
  }

  private validateAdminInput(dto: AdminNotificationCampaignInputDto) {
    const safeCopy = this.assertSafeCopy(dto.title, dto.body);
    const channelId = dto.channelId ?? this.defaultChannelForCategory(dto.category);
    const route = this.validateAndNormalizeRoute(
      dto.category,
      dto.entityType ?? null,
      dto.entityId ?? null,
      dto.route ?? null,
    );

    let scheduledFor: Date | null = null;
    if (dto.scheduledFor && dto.scheduledFor.trim().length > 0) {
      const parsed = new Date(dto.scheduledFor);
      if (isNaN(parsed.getTime())) {
        throw new BadRequestException('Invalid scheduledFor ISO timestamp');
      }
      if (parsed.getTime() < Date.now() - 60_000) {
        throw new BadRequestException('scheduledFor cannot be in the past');
      }
      scheduledFor = parsed;
    }

    return {
      ...safeCopy,
      channelId,
      route,
      scheduledFor,
    };
  }

  async previewAdminCampaign(dto: AdminNotificationCampaignInputDto) {
    const normalized = this.validateAdminInput(dto);
    const audience = await this.resolveAudience({
      audienceType: dto.audienceType,
      entityType: dto.entityType ?? null,
      entityId: dto.entityId ?? null,
      userIds: dto.userIds,
    });

    const isAccountSpecific =
      ACCOUNT_SPECIFIC_CATEGORIES.has(dto.category) || dto.audienceType !== 'ALL_OPTED_IN';
    const firebaseHealth = this.firebaseAdmin.getHealthDiagnostics();

    return {
      category: dto.category,
      audienceType: dto.audienceType,
      entitySummary: audience.entitySummary,
      title: normalized.title,
      body: normalized.body,
      channelId: normalized.channelId,
      route: normalized.route,
      scheduledFor: normalized.scheduledFor?.toISOString() ?? null,
      targetUserCount: audience.targetUserIds.length,
      targetDeviceCount: audience.devices.length,
      devicesByPlatform: {
        android: audience.devices.filter((d) => d.platform === 'ANDROID').length,
        ios: audience.devices.filter((d) => d.platform === 'IOS').length,
      },
      privacyMode: isAccountSpecific
        ? 'ACCOUNT_SCOPED_DATA_ONLY_ON_ANDROID'
        : 'PUBLIC_SAFE_NOTIFICATION',
      firebaseReady: this.firebaseAdmin.isConfiguredAndEnabled(),
      firebaseStatus: firebaseHealth.status,
      firebaseSummary: firebaseHealth.summary,
      sampleDataPayload: this.normalizeDataPayload({
        category: dto.category,
        channelId: normalized.channelId,
        route: normalized.route,
        ...(dto.entityType ? { entityType: dto.entityType } : {}),
        ...(dto.entityId ? { entityId: dto.entityId } : {}),
      }),
    };
  }

  async sendOrScheduleAdminCampaign(
    actor: User,
    dto: AdminNotificationCampaignInputDto,
    requestId: string,
  ) {
    if (dto.idempotencyKey) {
      const existing = await this.prisma.notificationCampaign.findUnique({
        where: { idempotencyKey: dto.idempotencyKey },
      });
      if (existing) {
        return {
          idempotentReplay: true,
          campaign: existing,
        };
      }
    }

    const normalized = this.validateAdminInput(dto);
    const audience = await this.resolveAudience({
      audienceType: dto.audienceType,
      entityType: dto.entityType ?? null,
      entityId: dto.entityId ?? null,
      userIds: dto.userIds,
    });

    const now = new Date();
    const isScheduled = Boolean(normalized.scheduledFor && normalized.scheduledFor.getTime() > now.getTime());
    const campaignStatus: NotificationCampaignStatus = isScheduled ? 'SCHEDULED' : 'QUEUED';
    const runAt = isScheduled ? normalized.scheduledFor! : now;

    const dataPayload = this.normalizeDataPayload({
      category: dto.category,
      channelId: normalized.channelId,
      route: normalized.route,
      ...(dto.entityType ? { entityType: dto.entityType } : {}),
      ...(dto.entityId ? { entityId: dto.entityId } : {}),
    });

    const created = await this.prisma.$transaction(async (tx) => {
      const campaign = await tx.notificationCampaign.create({
        data: {
          category: dto.category,
          audienceType: dto.audienceType,
          entityType: dto.entityType ?? null,
          entityId: dto.entityId ?? null,
          selectedUserIds: dto.userIds ? Array.from(new Set(dto.userIds)) : undefined,
          title: normalized.title,
          body: normalized.body,
          channelId: normalized.channelId,
          route: normalized.route,
          dataPayload,
          scheduledFor: normalized.scheduledFor,
          status: campaignStatus,
          idempotencyKey: dto.idempotencyKey ?? null,
          createdByUserId: actor.id,
          targetUserCount: audience.targetUserIds.length,
          targetDeviceCount: audience.devices.length,
        },
      });

      const job = await tx.notificationJob.create({
        data: {
          campaignId: campaign.id,
          idempotencyKey: `campaign:${campaign.id}`,
          status: 'PENDING',
          runAt,
        },
      });

      await this.audit.record(
        {
          actorUserId: actor.id,
          actorRole: actor.role,
          actionType: isScheduled ? 'NOTIFICATION_SCHEDULE' : 'NOTIFICATION_SEND',
          targetResource: 'notification_campaign',
          targetId: campaign.id,
          updatedValues: {
            category: campaign.category,
            audienceType: campaign.audienceType,
            targetUserCount: audience.targetUserIds.length,
            targetDeviceCount: audience.devices.length,
            scheduledFor: campaign.scheduledFor?.toISOString() ?? null,
            route: campaign.route,
          },
          result: 'SUCCESS',
          requestId,
        },
        tx,
      );

      return { campaign, job };
    });

    if (!isScheduled) {
      await this.processJobById(created.job.id);
    }

    const latestCampaign = await this.prisma.notificationCampaign.findUniqueOrThrow({
      where: { id: created.campaign.id },
      include: {
        jobs: {
          orderBy: { createdAt: 'desc' },
          take: 5,
        },
      },
    });

    return {
      idempotentReplay: false,
      campaign: latestCampaign,
    };
  }

  async enqueueSystemCampaign(
    input: EnqueueSystemCampaignInput,
    tx?: Prisma.TransactionClient,
  ): Promise<{ campaignId: string; jobId: string; skippedDuplicate: boolean } | null> {
    const db = tx ?? this.prisma;
    if (typeof db.notificationCampaign?.create !== 'function') return null;

    const existing = await db.notificationCampaign.findUnique({
      where: { idempotencyKey: input.idempotencyKey },
      select: { id: true, jobs: { select: { id: true }, take: 1 } },
    });
    if (existing) {
      return {
        campaignId: existing.id,
        jobId: existing.jobs[0]?.id ?? '',
        skippedDuplicate: true,
      };
    }

    const safeCopy = this.assertSafeCopy(input.title, input.body);
    const channelId = input.channelId ?? this.defaultChannelForCategory(input.category);
    const route = this.validateAndNormalizeRoute(
      input.category,
      input.entityType ?? null,
      input.entityId ?? null,
      input.route ?? null,
    );
    const now = new Date();
    const isScheduled = Boolean(input.scheduledFor && input.scheduledFor.getTime() > now.getTime());

    const campaign = await db.notificationCampaign.create({
      data: {
        category: input.category,
        audienceType: input.audienceType,
        entityType: input.entityType ?? null,
        entityId: input.entityId ?? null,
        selectedUserIds: input.userIds ? Array.from(new Set(input.userIds)) : undefined,
        title: safeCopy.title,
        body: safeCopy.body,
        channelId,
        route,
        dataPayload: this.normalizeDataPayload({
          category: input.category,
          channelId,
          route,
          ...(input.entityType ? { entityType: input.entityType } : {}),
          ...(input.entityId ? { entityId: input.entityId } : {}),
          ...(input.dataPayload ?? {}),
        }),
        scheduledFor: input.scheduledFor ?? null,
        status: isScheduled ? 'SCHEDULED' : 'QUEUED',
        idempotencyKey: input.idempotencyKey,
        createdByUserId: input.createdByUserId ?? null,
      },
    });

    const job = await db.notificationJob.create({
      data: {
        campaignId: campaign.id,
        idempotencyKey: `campaign:${campaign.id}`,
        status: 'PENDING',
        runAt: isScheduled ? input.scheduledFor! : now,
      },
    });

    return {
      campaignId: campaign.id,
      jobId: job.id,
      skippedDuplicate: false,
    };
  }

  async cancelAdminCampaign(actor: User, campaignId: string, requestId: string) {
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.notificationCampaign.findUnique({ where: { id: campaignId } });
      if (!existing) throw new NotFoundException('Notification campaign not found');

      if (existing.status === 'CANCELLED') {
        return existing;
      }
      if (existing.status !== 'SCHEDULED' && existing.status !== 'QUEUED' && existing.status !== 'DRAFT') {
        throw new ConflictException('Only scheduled or queued campaigns can be cancelled');
      }

      const now = new Date();
      const updated = await tx.notificationCampaign.update({
        where: { id: campaignId },
        data: { status: 'CANCELLED', cancelledAt: now },
      });

      await tx.notificationJob.updateMany({
        where: {
          campaignId,
          status: { in: ['PENDING', 'RETRY_SCHEDULED'] },
        },
        data: { status: 'CANCELLED', completedAt: now },
      });

      await this.audit.record(
        {
          actorUserId: actor.id,
          actorRole: actor.role,
          actionType: 'NOTIFICATION_CANCEL',
          targetResource: 'notification_campaign',
          targetId: campaignId,
          previousValues: { status: existing.status },
          updatedValues: { status: 'CANCELLED' },
          result: 'SUCCESS',
          requestId,
        },
        tx,
      );

      return updated;
    });
  }

  async retryAdminCampaign(actor: User, campaignId: string, requestId: string) {
    const existing = await this.prisma.notificationCampaign.findUnique({
      where: { id: campaignId },
      include: { jobs: { orderBy: { createdAt: 'desc' }, take: 1 } },
    });
    if (!existing) throw new NotFoundException('Notification campaign not found');

    if (existing.status !== 'FAILED' && existing.status !== 'PARTIALLY_FAILED') {
      throw new BadRequestException('Only failed or partially failed campaigns can be retried');
    }

    const latestJob = existing.jobs[0];
    if (!latestJob) {
      throw new ConflictException('Campaign has no dispatch job');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.notificationJob.update({
        where: { id: latestJob.id },
        data: {
          status: 'RETRY_SCHEDULED',
          runAt: new Date(),
          nextRetryAt: new Date(),
          maxAttempts: Math.max(latestJob.maxAttempts, latestJob.attemptCount + 1),
          lockedAt: null,
          lockedBy: null,
        },
      });
      await tx.notificationCampaign.update({
        where: { id: campaignId },
        data: { status: 'QUEUED' },
      });
      await this.audit.record(
        {
          actorUserId: actor.id,
          actorRole: actor.role,
          actionType: 'NOTIFICATION_RETRY',
          targetResource: 'notification_campaign',
          targetId: campaignId,
          previousValues: { status: existing.status },
          updatedValues: { status: 'QUEUED', jobId: latestJob.id },
          result: 'SUCCESS',
          requestId,
        },
        tx,
      );
    });

    await this.processJobById(latestJob.id);

    return this.getCampaignDetail(campaignId);
  }

  async listAdminCampaigns(query: AdminNotificationsQueryDto) {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 20;
    const where: Prisma.NotificationCampaignWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.category ? { category: query.category } : {}),
      ...(query.audienceType ? { audienceType: query.audienceType } : {}),
      ...(query.search
        ? {
            OR: [
              { title: { contains: query.search, mode: 'insensitive' } },
              { body: { contains: query.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const [items, total] = await Promise.all([
      this.prisma.notificationCampaign.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: {
          createdBy: {
            select: { id: true, profile: { select: { name: true } } },
          },
          jobs: {
            orderBy: { createdAt: 'desc' },
            take: 1,
            select: {
              id: true,
              status: true,
              attemptCount: true,
              maxAttempts: true,
              runAt: true,
              nextRetryAt: true,
              lastErrorCode: true,
              lastErrorSummary: true,
            },
          },
        },
      }),
      this.prisma.notificationCampaign.count({ where }),
    ]);

    return {
      items: items.map((c) => ({
        id: c.id,
        category: c.category,
        audienceType: c.audienceType,
        entityType: c.entityType,
        entityId: c.entityId,
        title: c.title,
        body: c.body,
        channelId: c.channelId,
        route: c.route,
        scheduledFor: c.scheduledFor,
        status: c.status,
        targetUserCount: c.targetUserCount,
        targetDeviceCount: c.targetDeviceCount,
        acceptedCount: c.acceptedCount,
        failedCount: c.failedCount,
        skippedCount: c.skippedCount,
        deliveryConfirmationNote:
          'acceptedCount reflects Firebase FCM API acceptance, not guaranteed end-device delivery.',
        dispatchedAt: c.dispatchedAt,
        completedAt: c.completedAt,
        cancelledAt: c.cancelledAt,
        lastErrorSummary: c.lastErrorSummary,
        createdByName: c.createdBy?.profile?.name ?? 'System',
        latestJob: c.jobs[0] ?? null,
        createdAt: c.createdAt,
      })),
      total,
      page,
      pageSize,
    };
  }

  async getCampaignDetail(campaignId: string) {
    const campaign = await this.prisma.notificationCampaign.findUnique({
      where: { id: campaignId },
      include: {
        createdBy: { select: { id: true, profile: { select: { name: true } } } },
        jobs: { orderBy: { createdAt: 'desc' }, take: 5 },
        deliveries: {
          orderBy: { createdAt: 'desc' },
          take: 100,
          include: {
            user: {
              select: {
                id: true,
                phone: true,
                profile: { select: { name: true } },
              },
            },
          },
        },
      },
    });
    if (!campaign) throw new NotFoundException('Notification campaign not found');

    return {
      id: campaign.id,
      category: campaign.category,
      audienceType: campaign.audienceType,
      entityType: campaign.entityType,
      entityId: campaign.entityId,
      title: campaign.title,
      body: campaign.body,
      channelId: campaign.channelId,
      route: campaign.route,
      dataPayload: campaign.dataPayload,
      scheduledFor: campaign.scheduledFor,
      status: campaign.status,
      targetUserCount: campaign.targetUserCount,
      targetDeviceCount: campaign.targetDeviceCount,
      acceptedCount: campaign.acceptedCount,
      failedCount: campaign.failedCount,
      skippedCount: campaign.skippedCount,
      deliveryConfirmationNote:
        'providerAccepted means FCM accepted the message request; device receipt is unconfirmed.',
      dispatchedAt: campaign.dispatchedAt,
      completedAt: campaign.completedAt,
      cancelledAt: campaign.cancelledAt,
      lastErrorSummary: campaign.lastErrorSummary,
      createdByName: campaign.createdBy?.profile?.name ?? 'System',
      jobs: campaign.jobs,
      deliveries: campaign.deliveries.map((d) => ({
        id: d.id,
        userId: d.userId,
        recipientName: d.user.profile?.name ?? 'User',
        recipientPhoneMasked: maskPhone(d.user.phone),
        platform: d.platform,
        status: d.status,
        providerAccepted: d.providerAccepted,
        deliveryConfirmed: d.deliveryConfirmed,
        providerMessageId: d.providerMessageId,
        providerErrorCode: d.providerErrorCode,
        providerErrorMessage: d.providerErrorMessage,
        attemptCount: d.attemptCount,
        lastAttemptAt: d.lastAttemptAt,
      })),
      createdAt: campaign.createdAt,
    };
  }

  async getUserUnreadNotificationCount(userId: string): Promise<{ unreadCount: number }> {
    const unreadRows = await this.prisma.notificationDelivery.findMany({
      where: {
        userId,
        status: 'PROVIDER_ACCEPTED',
        isRead: false,
      },
      distinct: ['campaignId'],
      select: { campaignId: true },
    });
    return { unreadCount: unreadRows.length };
  }

  async getUserNotificationFeed(userId: string, query: UserNotificationFeedQueryDto) {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 20;

    const [rows, distinctCampaigns, unreadRows] = await Promise.all([
      this.prisma.notificationDelivery.findMany({
        where: {
          userId,
          status: 'PROVIDER_ACCEPTED',
        },
        distinct: ['campaignId'],
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: {
          campaign: {
            select: {
              id: true,
              category: true,
              title: true,
              body: true,
              channelId: true,
              route: true,
              entityType: true,
              entityId: true,
              createdAt: true,
            },
          },
        },
      }),
      this.prisma.notificationDelivery.findMany({
        where: {
          userId,
          status: 'PROVIDER_ACCEPTED',
        },
        distinct: ['campaignId'],
        select: { campaignId: true },
      }),
      this.prisma.notificationDelivery.findMany({
        where: {
          userId,
          status: 'PROVIDER_ACCEPTED',
          isRead: false,
        },
        distinct: ['campaignId'],
        select: { campaignId: true },
      }),
    ]);

    const items = rows.map((row) => ({
      id: row.campaign.id,
      deliveryId: row.id,
      category: row.campaign.category,
      title: row.campaign.title,
      body: row.campaign.body,
      channelId: row.campaign.channelId,
      route: row.campaign.route,
      entityType: row.campaign.entityType,
      entityId: row.campaign.entityId,
      isRead: row.isRead,
      readAt: row.readAt,
      receivedAt: row.lastAttemptAt ?? row.createdAt,
    }));

    return {
      items,
      total: distinctCampaigns.length,
      unreadCount: unreadRows.length,
      page,
      pageSize,
    };
  }

  async markNotificationAsRead(userId: string, notificationId: string) {
    const match = await this.prisma.notificationDelivery.findFirst({
      where: {
        userId,
        status: 'PROVIDER_ACCEPTED',
        OR: [{ campaignId: notificationId }, { id: notificationId }],
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        campaignId: true,
        isRead: true,
        readAt: true,
      },
    });
    if (!match) {
      throw new NotFoundException('Notification not found');
    }

    const readAt = match.isRead && match.readAt ? match.readAt : new Date();
    await this.prisma.notificationDelivery.updateMany({
      where: {
        userId,
        campaignId: match.campaignId,
        status: 'PROVIDER_ACCEPTED',
        isRead: false,
      },
      data: {
        isRead: true,
        readAt,
      },
    });

    const { unreadCount } = await this.getUserUnreadNotificationCount(userId);
    return {
      id: match.campaignId,
      isRead: true,
      readAt,
      unreadCount,
    };
  }

  async markAllNotificationsAsRead(userId: string) {
    const readAt = new Date();
    const res = await this.prisma.notificationDelivery.updateMany({
      where: {
        userId,
        status: 'PROVIDER_ACCEPTED',
        isRead: false,
      },
      data: {
        isRead: true,
        readAt,
      },
    });
    return {
      updatedCount: res.count,
      readAt,
      unreadCount: 0,
    };
  }

  /**
   * Scans due durable reminders and pending/retryable jobs. Safe across restarts and concurrent workers.
   */
  async runWorkerTick(): Promise<{ remindersQueued: number; jobsProcessed: number }> {
    if (this.tickRunning) {
      return { remindersQueued: 0, jobsProcessed: 0 };
    }
    this.tickRunning = true;
    try {
      const now = new Date();
      // Recover stale locks left by crashed processes (> 5 minutes old).
      await this.prisma.notificationJob.updateMany({
        where: {
          status: 'PROCESSING',
          lockedAt: { lt: new Date(now.getTime() - 5 * 60_000) },
        },
        data: {
          status: 'RETRY_SCHEDULED',
          runAt: now,
          lockedAt: null,
          lockedBy: null,
        },
      });

      const remindersQueued = await this.materializeDueReminders(now);

      const dueJobs = await this.prisma.notificationJob.findMany({
        where: {
          status: { in: ['PENDING', 'RETRY_SCHEDULED'] },
          runAt: { lte: new Date() },
        },
        orderBy: [{ runAt: 'asc' }, { createdAt: 'asc' }],
        take: 10,
        select: { id: true },
      });

      let jobsProcessed = 0;
      for (const job of dueJobs) {
        const processed = await this.processJobById(job.id);
        if (processed) jobsProcessed++;
      }

      return { remindersQueued, jobsProcessed };
    } catch {
      this.logger.warn(
        JSON.stringify({
          event: 'notification_worker_tick_error',
          message: 'Notification worker could not finish this tick.',
        }),
      );
      return { remindersQueued: 0, jobsProcessed: 0 };
    } finally {
      this.tickRunning = false;
    }
  }

  async materializeDueReminders(now = new Date()): Promise<number> {
    if (!this.firebaseAdmin.isEnabled()) {
      return 0;
    }

    const dueReminders = await this.prisma.reminderPreference.findMany({
      where: {
        status: 'PENDING',
        isEnabled: true,
        scheduledFor: { lte: now },
      },
      orderBy: { scheduledFor: 'asc' },
      take: 25,
    });

    let count = 0;
    for (const reminder of dueReminders) {
      const claimed = await this.prisma.$transaction(async (tx) => {
        const updateRes = await tx.reminderPreference.updateMany({
          where: { id: reminder.id, status: 'PENDING' },
          data: { status: 'PROCESSED' },
        });
        if (updateRes.count === 0) return false;

        if (reminder.entityType === 'BOOKING') {
          const booking = await tx.booking.findUnique({
            where: { id: reminder.entityId },
            include: { service: { select: { title: true } } },
          });
          if (!booking || booking.status !== 'CONFIRMED' || booking.startAt <= now) {
            return false;
          }
          await this.enqueueSystemCampaign(
            {
              category: 'BOOKING_REMINDER',
              audienceType: 'SELECTED_USERS',
              userIds: [reminder.userId],
              entityType: 'BOOKING',
              entityId: booking.id,
              title: 'Upcoming Consultation Reminder',
              body: `Your ${booking.service.title} session starts soon.`,
              channelId: 'bookings',
              route: `/bookings/details/${booking.id}`,
              idempotencyKey: `reminder:${reminder.id}:${reminder.scheduledFor.toISOString()}`,
            },
            tx,
          );
          return true;
        }

        if (reminder.entityType === 'LIVE_SESSION') {
          const reg = await tx.liveSessionRegistration.findUnique({
            where: {
              userId_sessionId: { userId: reminder.userId, sessionId: reminder.entityId },
            },
            include: { session: true },
          });
          if (
            !reg ||
            reg.status !== 'REGISTERED' ||
            reg.session.sessionStatus === 'CANCELLED' ||
            reg.session.sessionStatus === 'COMPLETED' ||
            reg.session.publicationStatus !== 'PUBLISHED' ||
            reg.session.startAt <= now
          ) {
            return false;
          }
          await this.enqueueSystemCampaign(
            {
              category: 'LIVE_SESSION_REMINDER',
              audienceType: 'SELECTED_USERS',
              userIds: [reminder.userId],
              entityType: 'LIVE_SESSION',
              entityId: reg.sessionId,
              title: `Live Class Reminder: ${reg.session.title}`,
              body: `Your registered live class begins soon. Tap to view session details.`,
              channelId: 'live_classes',
              route: `/home/live/${reg.sessionId}`,
              idempotencyKey: `reminder:${reminder.id}:${reminder.scheduledFor.toISOString()}`,
            },
            tx,
          );
          return true;
        }
        return false;
      });
      if (claimed) count++;
    }
    return count;
  }

  async processJobById(jobId: string): Promise<boolean> {
    const now = new Date();
    // Claim job atomically so only one worker executes a given attempt.
    const claimed = await this.prisma.notificationJob.updateMany({
      where: {
        id: jobId,
        status: { in: ['PENDING', 'RETRY_SCHEDULED'] },
        runAt: { lte: new Date() },
      },
      data: {
        status: 'PROCESSING',
        lockedAt: now,
        lockedBy: this.workerId,
        lastAttemptAt: now,
        attemptCount: { increment: 1 },
      },
    });
    if (claimed.count === 0) return false;

    const job = await this.prisma.notificationJob.findUnique({
      where: { id: jobId },
      include: { campaign: true },
    });
    if (!job) return false;

    const campaign = job.campaign;
    if (campaign.status === 'CANCELLED') {
      await this.prisma.notificationJob.update({
        where: { id: job.id },
        data: { status: 'CANCELLED', completedAt: now, lockedAt: null, lockedBy: null },
      });
      return true;
    }

    await this.prisma.notificationCampaign.update({
      where: { id: campaign.id },
      data: {
        status: 'DISPATCHING',
        dispatchedAt: campaign.dispatchedAt ?? now,
      },
    });

    // On first attempt, materialize recipient/device delivery rows idempotently.
    if (job.attemptCount <= 1) {
      const selectedIds = Array.isArray(campaign.selectedUserIds)
        ? campaign.selectedUserIds.filter((v): v is string => typeof v === 'string')
        : undefined;
      const audience = await this.resolveAudience({
        audienceType: campaign.audienceType,
        entityType: campaign.entityType,
        entityId: campaign.entityId,
        userIds: selectedIds,
      });

      const deviceRows = audience.devices.map((d) => ({
        campaignId: campaign.id,
        jobId: job.id,
        userId: d.userId,
        deviceId: d.id,
        deliveryKey: `${job.id}:${d.id}`,
        platform: d.platform,
        status: NotificationDeliveryStatus.PENDING,
      }));

      const usersWithDevice = new Set(audience.devices.map((d) => d.userId));
      const skippedUsers = audience.targetUserIds.filter((uid) => !usersWithDevice.has(uid));
      const skippedRows = skippedUsers.slice(0, 500).map((uid) => ({
        campaignId: campaign.id,
        jobId: job.id,
        userId: uid,
        deviceId: null,
        deliveryKey: `${job.id}:no_device:${uid}`,
        platform: null,
        status: NotificationDeliveryStatus.SKIPPED,
        providerErrorCode: 'NO_ACTIVE_DEVICE',
        providerErrorMessage: 'User has no active opted-in device token.',
      }));

      if (deviceRows.length + skippedRows.length > 0) {
        await this.prisma.notificationDelivery.createMany({
          data: [...deviceRows, ...skippedRows],
          skipDuplicates: true,
        });
      }

      await this.prisma.notificationCampaign.update({
        where: { id: campaign.id },
        data: {
          targetUserCount: audience.targetUserIds.length,
          targetDeviceCount: audience.devices.length,
        },
      });
    }

    // Only attempt deliveries that are still pending or temporary-failed with active devices.
    const pendingDeliveries = await this.prisma.notificationDelivery.findMany({
      where: {
        jobId: job.id,
        status: { in: ['PENDING', 'FAILED_TEMPORARY'] },
        deviceId: { not: null },
      },
      include: {
        device: {
          select: {
            id: true,
            userId: true,
            token: true,
            platform: true,
            isActive: true,
            notificationsEnabled: true,
            session: { select: { userId: true, revokedAt: true, expiresAt: true } },
          },
        },
      },
    });

    const sendable: Array<{
      deliveryId: string;
      device: NonNullable<(typeof pendingDeliveries)[number]['device']>;
    }> = [];
    const inactiveDeliveryIds: string[] = [];

    for (const d of pendingDeliveries) {
      if (!d.device || !d.device.isActive || !d.device.notificationsEnabled ||
          d.device.userId !== d.userId || !d.device.session ||
          d.device.session.userId !== d.userId || d.device.session.revokedAt ||
          d.device.session.expiresAt <= now) {
        inactiveDeliveryIds.push(d.id);
      } else {
        sendable.push({ deliveryId: d.id, device: d.device });
      }
    }

    if (inactiveDeliveryIds.length > 0) {
      await this.prisma.notificationDelivery.updateMany({
        where: { id: { in: inactiveDeliveryIds } },
        data: {
          status: 'SKIPPED',
          providerErrorCode: 'DEVICE_INACTIVE',
          providerErrorMessage: 'Device token became inactive prior to dispatch.',
          lastAttemptAt: now,
        },
      });
    }

    const isAccountSpecific =
      ACCOUNT_SPECIFIC_CATEGORIES.has(campaign.category) ||
      campaign.audienceType !== 'ALL_OPTED_IN';
    const baseData = this.normalizeDataPayload(
      typeof campaign.dataPayload === 'object' && campaign.dataPayload !== null
        ? (campaign.dataPayload as Record<string, unknown>)
        : {},
    );

    const invalidDeviceIds: string[] = [];
    let hasTemporaryFailure = false;
    let lastErrorCode: string | null = null;
    let lastErrorSummary: string | null = null;

    // Batch in groups of 500 (FCM sendEach limit).
    for (let i = 0; i < sendable.length; i += 500) {
      const chunk = sendable.slice(i, i + 500);
      const messages: FirebaseSendMessage[] = chunk.map(({ deliveryId, device }) => {
        const isSupportChat = campaign.category === 'SUPPORT_CHAT_REPLY';
        const messageData: Record<string, string> = {
          ...(isAccountSpecific ? {} : baseData),
          notificationId: campaign.id,
          dedupeKey: `camp:${campaign.id}:${deliveryId}`,
          channelId: campaign.channelId,
          type: campaign.category,
          title: isSupportChat
            ? campaign.title
            : isAccountSpecific
              ? 'New notification'
              : campaign.title,
          body: isSupportChat
            ? campaign.body
            : isAccountSpecific
              ? 'Open the app to view your update.'
              : campaign.body,
          ...(isSupportChat
            ? { targetUserId: device.userId, route: campaign.route || '/chat', ...(baseData['conversationId'] ? { conversationId: baseData['conversationId'] } : {}), ...(baseData['unreadCount'] ? { unreadCount: baseData['unreadCount'] } : {}) }
            : isAccountSpecific
              ? { targetUserId: device.userId, route: '/home/notifications' }
              : campaign.route ? { route: campaign.route } : {}),
        };

        const sendDataOnlyAndroid = isAccountSpecific && device.platform === 'ANDROID';
        return {
          token: device.token,
          ...(sendDataOnlyAndroid ? {} : {
            notification: { title: messageData['title']!, body: messageData['body']! },
          }),
          data: messageData,
          android: {
            priority: 'high',
            ...(sendDataOnlyAndroid
              ? {}
              : { notification: { channelId: campaign.channelId } }),
          },
        };
      });

      const batchResult = await this.firebaseAdmin.sendBatch(messages);
      const attemptTime = new Date();

      for (let j = 0; j < chunk.length; j++) {
        const entry = chunk[j]!;
        const res = batchResult.responses[j] ?? {
          success: false,
          errorCode: 'messaging/internal-error',
          errorMessage: 'Missing batch response item',
        };

        if (res.success) {
          await this.prisma.notificationDelivery.update({
            where: { id: entry.deliveryId },
            data: {
              status: 'PROVIDER_ACCEPTED',
              providerAccepted: true,
              deliveryConfirmed: false,
              providerMessageId: res.messageId?.slice(0, 200) ?? null,
              providerErrorCode: null,
              providerErrorMessage: null,
              attemptCount: { increment: 1 },
              lastAttemptAt: attemptTime,
            },
          });
        } else {
          const kind = classifyFirebaseError(res.errorCode);
          lastErrorCode = res.errorCode ?? 'messaging/unknown-error';
          lastErrorSummary = res.errorMessage ?? 'Firebase send failed';

          let status: NotificationDeliveryStatus = 'FAILED_PERMANENT';
          if (kind === 'INVALID_TOKEN') {
            status = 'INVALID_TOKEN_REMOVED';
            invalidDeviceIds.push(entry.device.id);
          } else if (kind === 'TEMPORARY') {
            status = 'FAILED_TEMPORARY';
            hasTemporaryFailure = true;
          }

          await this.prisma.notificationDelivery.update({
            where: { id: entry.deliveryId },
            data: {
              status,
              providerAccepted: false,
              deliveryConfirmed: false,
              providerErrorCode: lastErrorCode.slice(0, 100),
              providerErrorMessage: lastErrorSummary.slice(0, 300),
              attemptCount: { increment: 1 },
              lastAttemptAt: attemptTime,
            },
          });
        }
      }
    }

    if (invalidDeviceIds.length > 0) {
      await this.devices.markInvalidDeviceTokens(invalidDeviceIds, 'FCM_UNREGISTERED');
    }

    // Aggregate authoritative delivery counters.
    const counts = await this.prisma.notificationDelivery.groupBy({
      by: ['status'],
      where: { campaignId: campaign.id },
      _count: { _all: true },
    });
    const byStatus: Record<string, number> = {};
    for (const row of counts) byStatus[row.status] = row._count._all;

    const acceptedCount = byStatus['PROVIDER_ACCEPTED'] ?? 0;
    const skippedCount = byStatus['SKIPPED'] ?? 0;
    const tempFailedCount = byStatus['FAILED_TEMPORARY'] ?? 0;
    const permFailedCount =
      (byStatus['FAILED_PERMANENT'] ?? 0) + (byStatus['INVALID_TOKEN_REMOVED'] ?? 0);
    const failedCount = tempFailedCount + permFailedCount;

    const finishedAt = new Date();
    const canRetry = hasTemporaryFailure && job.attemptCount < job.maxAttempts;

    if (canRetry) {
      const backoffMs = 30_000 * Math.pow(3, Math.max(0, job.attemptCount - 1));
      const nextRetryAt = new Date(finishedAt.getTime() + backoffMs);
      await this.prisma.$transaction(async (tx) => {
        await tx.notificationJob.update({
          where: { id: job.id },
          data: {
            status: 'RETRY_SCHEDULED',
            runAt: nextRetryAt,
            nextRetryAt,
            lockedAt: null,
            lockedBy: null,
            lastErrorCode,
            lastErrorSummary,
          },
        });
        await tx.notificationCampaign.update({
          where: { id: campaign.id },
          data: {
            status: 'DISPATCHING',
            acceptedCount,
            failedCount,
            skippedCount,
            lastErrorSummary,
          },
        });
      });
      return true;
    }

    let finalCampaignStatus: NotificationCampaignStatus;
    let finalJobStatus: NotificationJobStatus;

    if (sendable.length === 0 && acceptedCount === 0 && failedCount === 0) {
      finalCampaignStatus = 'COMPLETED';
      finalJobStatus = 'SKIPPED';
    } else if (failedCount === 0) {
      finalCampaignStatus = 'COMPLETED';
      finalJobStatus = 'PROVIDER_ACCEPTED';
    } else if (acceptedCount > 0) {
      finalCampaignStatus = 'PARTIALLY_FAILED';
      finalJobStatus = 'PARTIAL_FAILURE';
    } else {
      finalCampaignStatus = 'FAILED';
      finalJobStatus = 'FAILED';
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.notificationJob.update({
        where: { id: job.id },
        data: {
          status: finalJobStatus,
          completedAt: finishedAt,
          lockedAt: null,
          lockedBy: null,
          lastErrorCode,
          lastErrorSummary,
        },
      });
      await tx.notificationCampaign.update({
        where: { id: campaign.id },
        data: {
          status: finalCampaignStatus,
          acceptedCount,
          failedCount,
          skippedCount,
          completedAt: finishedAt,
          lastErrorSummary,
        },
      });

      if (finalCampaignStatus === 'FAILED' || finalCampaignStatus === 'PARTIALLY_FAILED') {
        await tx.systemOperationEvent.create({
          data: {
            category: 'BACKGROUND_JOB',
            operationName: 'NOTIFICATION_CAMPAIGN_DISPATCH',
            status: 'FAILED',
            sanitizedMessage: (lastErrorSummary ?? 'One or more push deliveries failed').slice(0, 300),
            metadata: {
              campaignId: campaign.id,
              jobId: job.id,
              acceptedCount,
              failedCount,
            },
          },
        });
      }
    });

    return true;
  }
}
