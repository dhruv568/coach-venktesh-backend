import { Injectable, Logger, Optional } from '@nestjs/common';
import type {
  NotificationAudienceType,
  NotificationCategory,
  Prisma,
} from '../generated/prisma/client.js';
import { PrismaService } from '../database/prisma.service.js';
import { FirebaseAdminService } from './firebase-admin.service.js';
import { NotificationDispatcherService } from './notification-dispatcher.service.js';

export type NotificationHookType =
  | 'LIVE_SESSION_ANNOUNCEMENT'
  | 'LIVE_SESSION_REMINDER'
  | 'LIVE_SESSION_RESCHEDULED'
  | 'LIVE_SESSION_CANCELLED'
  | 'NEW_COURSE_ANNOUNCEMENT'
  | 'COURSE_UPDATE'
  | 'BOOKING_CONFIRMATION'
  | 'BOOKING_REMINDER'
  | 'BOOKING_RESCHEDULED'
  | 'BOOKING_CANCELLED'
  | 'SUPPORT_CHAT_REPLY';

export interface NotificationHookInput {
  hookType: NotificationHookType;
  entityType: 'LIVE_SESSION' | 'BOOKING' | 'COURSE' | 'CHAT_CONVERSATION';
  entityId: string;
  targetAudience: 'ALL_ELIGIBLE' | 'REGISTERED_USERS' | 'BOOKING_OWNER' | 'COURSE_ENROLLED' | 'CHAT_OWNER';
  title: string;
  body?: string;
  route?: string;
  targetUserId?: string;
  payload: Record<string, unknown>;
  scheduledFor?: Date | null;
  dedupeKey?: string;
}

/**
 * Persists sanitized notification hook events and, when Firebase is enabled,
 * enqueues durable database-backed FCM delivery campaigns.
 */
@Injectable()
export class NotificationHooksService {
  private readonly logger = new Logger(NotificationHooksService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly firebaseAdmin?: FirebaseAdminService,
    @Optional() private readonly dispatcher?: NotificationDispatcherService,
  ) {}

  private mapHookToCampaign(input: NotificationHookInput): {
    category: NotificationCategory;
    audienceType: NotificationAudienceType;
    body: string;
  } {
    const category = input.hookType as NotificationCategory;
    let audienceType: NotificationAudienceType = 'ALL_OPTED_IN';
    switch (input.targetAudience) {
      case 'BOOKING_OWNER':
      case 'CHAT_OWNER':
        audienceType = input.targetUserId ? 'SELECTED_USERS' : 'BOOKING_OWNER';
        break;
      case 'REGISTERED_USERS':
        audienceType = 'LIVE_SESSION_REGISTERED';
        break;
      case 'COURSE_ENROLLED':
        audienceType = 'COURSE_ENROLLED';
        break;
      case 'ALL_ELIGIBLE':
      default:
        audienceType =
          input.entityType === 'LIVE_SESSION' ? 'LIVE_SESSION_ELIGIBLE' : 'ALL_OPTED_IN';
        break;
    }

    const defaultBody = (() => {
      switch (input.hookType) {
        case 'LIVE_SESSION_ANNOUNCEMENT':
          return 'A new live class has been scheduled. Tap to view details and register.';
        case 'LIVE_SESSION_REMINDER':
          return 'Your registered live class starts soon.';
        case 'LIVE_SESSION_RESCHEDULED':
          return 'The schedule for your live class has changed. Tap to see the updated time.';
        case 'LIVE_SESSION_CANCELLED':
          return 'This live class has been cancelled. Tap to check your schedule.';
        case 'NEW_COURSE_ANNOUNCEMENT':
          return 'A new course is now available to explore.';
        case 'COURSE_UPDATE':
          return 'New content has been published in your enrolled course.';
        case 'BOOKING_CONFIRMATION':
          return 'Your consultation booking is confirmed.';
        case 'BOOKING_REMINDER':
          return 'Your upcoming consultation starts soon.';
        case 'BOOKING_RESCHEDULED':
          return 'Your consultation booking time has been updated.';
        case 'BOOKING_CANCELLED':
          return 'Your consultation booking has been cancelled.';
        case 'SUPPORT_CHAT_REPLY':
          return 'You have a new reply from Student Support.';
      }
    })();

    return {
      category,
      audienceType,
      body: (input.body ?? defaultBody).slice(0, 500),
    };
  }

  async emitHook(
    input: NotificationHookInput,
    tx?: Prisma.TransactionClient,
  ): Promise<{ id: string; status: string } | null> {
    const client = tx ?? this.prisma;
    if (typeof client.notificationHookEvent?.create !== 'function') {
      return null;
    }

    const firebaseEnabled = this.firebaseAdmin?.isEnabled() ?? false;
    const dedupeKey = input.dedupeKey ?? null;
    if (dedupeKey && typeof client.notificationHookEvent.findUnique === 'function') {
      const existing = await client.notificationHookEvent.findUnique({
        where: { dedupeKey },
        select: { id: true, status: true },
      });
      if (existing) {
        return existing;
      }
    }

    let campaignId: string | null = null;
    let jobId: string | null = null;
    let status = 'PREPARED_NO_PROVIDER';

    if (firebaseEnabled && this.dispatcher) {
      const mapped = this.mapHookToCampaign(input);
      const campaignKey = dedupeKey
        ? `hook:${dedupeKey}`
        : `hook:${input.hookType}:${input.entityId}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;

      const enqueued = await this.dispatcher.enqueueSystemCampaign(
        {
          category: mapped.category,
          audienceType: mapped.audienceType,
          entityType: input.entityType,
          entityId: input.entityId,
          userIds: input.targetUserId ? [input.targetUserId] : undefined,
          title: input.title,
          body: mapped.body,
          route: input.route ?? null,
          scheduledFor: input.scheduledFor ?? null,
          idempotencyKey: campaignKey,
          ...(input.hookType === 'SUPPORT_CHAT_REPLY'
            ? {
                dataPayload: {
                  conversationId: String(input.payload['conversationId'] ?? ''),
                  unreadCount: String(input.payload['unreadCount'] ?? '1'),
                },
              }
            : {}),
        },
        tx,
      );
      if (enqueued) {
        campaignId = enqueued.campaignId;
        jobId = enqueued.jobId;
        status = input.scheduledFor && input.scheduledFor > new Date() ? 'SCHEDULED' : 'QUEUED';
      }
    }

    const sanitizedPayload: Record<string, unknown> = {
      ...input.payload,
      hookVersion: 2,
      provider: firebaseEnabled ? 'firebase_fcm' : 'firebase_pending',
    };

    const record = await client.notificationHookEvent.create({
      data: {
        hookType: input.hookType,
        entityType: input.entityType,
        entityId: input.entityId,
        targetAudience: input.targetAudience,
        title: input.title.slice(0, 200),
        payload: sanitizedPayload as unknown as Prisma.InputJsonValue,
        scheduledFor: input.scheduledFor ?? null,
        status,
        ...(dedupeKey ? { dedupeKey } : {}),
        ...(campaignId ? { campaignId } : {}),
      },
      select: { id: true, status: true },
    });

    this.logger.log(
      JSON.stringify({
        event: 'notification_hook_prepared',
        hookType: input.hookType,
        entityType: input.entityType,
        entityId: input.entityId,
        status: record.status,
      }),
    );

    if (!tx && jobId && status === 'QUEUED' && this.dispatcher) {
      setImmediate(() => {
        void this.dispatcher!.processJobById(jobId).catch(() => {});
      });
    }

    return record;
  }

  async prepareLiveSessionAnnouncement(
    session: { id: string; title: string; startAt: Date; timezone: string; accessType: string },
    tx?: Prisma.TransactionClient,
  ) {
    return this.emitHook(
      {
        hookType: 'LIVE_SESSION_ANNOUNCEMENT',
        entityType: 'LIVE_SESSION',
        entityId: session.id,
        targetAudience: 'ALL_ELIGIBLE',
        title: session.title,
        body: `New live class "${session.title}" is now open. Tap to view details.`,
        route: `/home/live/${session.id}`,
        payload: {
          startAtUtc: session.startAt.toISOString(),
          timezone: session.timezone,
          accessType: session.accessType,
        },
        scheduledFor: null,
        dedupeKey: `live_announce:${session.id}`,
      },
      tx,
    );
  }

  async prepareLiveSessionReminder(
    session: { id: string; title: string; startAt: Date; timezone: string },
    reminderAt: Date,
    tx?: Prisma.TransactionClient,
  ) {
    return this.emitHook(
      {
        hookType: 'LIVE_SESSION_REMINDER',
        entityType: 'LIVE_SESSION',
        entityId: session.id,
        targetAudience: 'REGISTERED_USERS',
        title: session.title,
        body: `Reminder: "${session.title}" starts soon.`,
        route: `/home/live/${session.id}`,
        payload: {
          startAtUtc: session.startAt.toISOString(),
          timezone: session.timezone,
        },
        scheduledFor: reminderAt,
        dedupeKey: `live_reminder:${session.id}:${session.startAt.toISOString()}`,
      },
      tx,
    );
  }

  async prepareLiveSessionRescheduled(
    session: {
      id: string;
      title: string;
      previousStartAt: Date;
      newStartAt: Date;
      timezone: string;
    },
    tx?: Prisma.TransactionClient,
  ) {
    return this.emitHook(
      {
        hookType: 'LIVE_SESSION_RESCHEDULED',
        entityType: 'LIVE_SESSION',
        entityId: session.id,
        targetAudience: 'REGISTERED_USERS',
        title: session.title,
        body: `Live class "${session.title}" has been rescheduled. Tap for the updated time.`,
        route: `/home/live/${session.id}`,
        payload: {
          previousStartAtUtc: session.previousStartAt.toISOString(),
          newStartAtUtc: session.newStartAt.toISOString(),
          timezone: session.timezone,
        },
      },
      tx,
    );
  }

  async prepareLiveSessionCancelled(
    session: { id: string; title: string; reason?: string | null },
    tx?: Prisma.TransactionClient,
  ) {
    return this.emitHook(
      {
        hookType: 'LIVE_SESSION_CANCELLED',
        entityType: 'LIVE_SESSION',
        entityId: session.id,
        targetAudience: 'REGISTERED_USERS',
        title: session.title,
        body: `Live class "${session.title}" was cancelled.`,
        route: '/home/live',
        payload: {
          reason: session.reason ? session.reason.slice(0, 200) : null,
        },
      },
      tx,
    );
  }

  async prepareCoursePublished(
    course: { id: string; title: string },
    tx?: Prisma.TransactionClient,
  ) {
    return this.emitHook(
      {
        hookType: 'NEW_COURSE_ANNOUNCEMENT',
        entityType: 'COURSE',
        entityId: course.id,
        targetAudience: 'ALL_ELIGIBLE',
        title: `New Course: ${course.title}`,
        body: `Explore "${course.title}" now in the course catalogue.`,
        route: `/courses/course/${course.id}`,
        payload: { courseTitle: course.title },
        dedupeKey: `course_publish:${course.id}`,
      },
      tx,
    );
  }

  async prepareCourseLessonPublished(
    course: { id: string; title: string },
    lesson: { id: string; title: string },
    tx?: Prisma.TransactionClient,
  ) {
    return this.emitHook(
      {
        hookType: 'COURSE_UPDATE',
        entityType: 'COURSE',
        entityId: course.id,
        targetAudience: 'COURSE_ENROLLED',
        title: `Course Updated: ${course.title}`,
        body: `A new lesson "${lesson.title}" is ready to watch.`,
        route: `/courses/course/${course.id}/lessons/${lesson.id}`,
        payload: { courseTitle: course.title, lessonId: lesson.id },
        dedupeKey: `lesson_publish:${lesson.id}`,
      },
      tx,
    );
  }

  async prepareBookingConfirmed(
    booking: { id: string; userId: string; serviceTitle: string; startAt: Date },
    tx?: Prisma.TransactionClient,
  ) {
    return this.emitHook(
      {
        hookType: 'BOOKING_CONFIRMATION',
        entityType: 'BOOKING',
        entityId: booking.id,
        targetAudience: 'BOOKING_OWNER',
        targetUserId: booking.userId,
        title: 'Consultation Confirmed',
        body: `Your ${booking.serviceTitle} consultation is confirmed.`,
        route: `/bookings/details/${booking.id}`,
        payload: {
          serviceTitle: booking.serviceTitle,
          startAtUtc: booking.startAt.toISOString(),
        },
        dedupeKey: `booking_confirm:${booking.id}`,
      },
      tx,
    );
  }

  async prepareBookingRescheduled(
    booking: {
      id: string;
      userId: string;
      serviceTitle: string;
      previousStartAt: Date;
      newStartAt: Date;
    },
    tx?: Prisma.TransactionClient,
  ) {
    return this.emitHook(
      {
        hookType: 'BOOKING_RESCHEDULED',
        entityType: 'BOOKING',
        entityId: booking.id,
        targetAudience: 'BOOKING_OWNER',
        targetUserId: booking.userId,
        title: 'Consultation Rescheduled',
        body: `Your ${booking.serviceTitle} booking time was updated.`,
        route: `/bookings/details/${booking.id}`,
        payload: {
          serviceTitle: booking.serviceTitle,
          previousStartAtUtc: booking.previousStartAt.toISOString(),
          newStartAtUtc: booking.newStartAt.toISOString(),
        },
      },
      tx,
    );
  }

  async prepareBookingCancelled(
    booking: { id: string; userId: string; serviceTitle: string; reason?: string | null },
    tx?: Prisma.TransactionClient,
  ) {
    return this.emitHook(
      {
        hookType: 'BOOKING_CANCELLED',
        entityType: 'BOOKING',
        entityId: booking.id,
        targetAudience: 'BOOKING_OWNER',
        targetUserId: booking.userId,
        title: 'Consultation Cancelled',
        body: `Your ${booking.serviceTitle} booking has been cancelled.`,
        route: `/bookings/details/${booking.id}`,
        payload: {
          serviceTitle: booking.serviceTitle,
          reason: booking.reason ? booking.reason.slice(0, 200) : null,
        },
      },
      tx,
    );
  }

  async prepareSupportChatReply(
    input: {
      conversationId: string;
      studentUserId: string;
      messageId: string;
      unreadCount: number;
      isUnreadReminder?: boolean;
    },
    tx?: Prisma.TransactionClient,
  ) {
    // Generic copy only: never include private chat message content in push payloads.
    const title = 'Student Support';
    const body = input.isUnreadReminder
      ? 'You have unread support messages. Tap to open chat.'
      : 'You have a new reply from Student Support. Tap to view.';

    return this.emitHook(
      {
        hookType: 'SUPPORT_CHAT_REPLY',
        entityType: 'CHAT_CONVERSATION',
        entityId: input.conversationId,
        targetAudience: 'CHAT_OWNER',
        targetUserId: input.studentUserId,
        title,
        body,
        route: '/chat',
        payload: {
          conversationId: input.conversationId,
          unreadCount: String(Math.max(1, input.unreadCount)),
        },
        dedupeKey: input.isUnreadReminder
          ? `chat_unread:${input.conversationId}:${input.messageId}`
          : `chat_reply:${input.messageId}`,
      },
      tx,
    );
  }
}
