import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../database/prisma.service.js';

export type LiveSessionNotificationHookType =
  | 'LIVE_SESSION_ANNOUNCEMENT'
  | 'LIVE_SESSION_REMINDER'
  | 'LIVE_SESSION_RESCHEDULED'
  | 'LIVE_SESSION_CANCELLED';

export interface NotificationHookInput {
  hookType: LiveSessionNotificationHookType;
  entityType: 'LIVE_SESSION' | 'BOOKING';
  entityId: string;
  targetAudience: 'ALL_ELIGIBLE' | 'REGISTERED_USERS' | 'BOOKING_OWNER';
  title: string;
  payload: Record<string, unknown>;
  scheduledFor?: Date | null;
}

/**
 * Prepares sanitized notification hook events for future Firebase Cloud Messaging (FCM)
 * integration without dispatching external push notifications yet.
 */
@Injectable()
export class NotificationHooksService {
  private readonly logger = new Logger(NotificationHooksService.name);

  constructor(private readonly prisma: PrismaService) {}

  async emitHook(
    input: NotificationHookInput,
    tx?: Prisma.TransactionClient,
  ): Promise<{ id: string; status: string } | null> {
    const client = tx ?? this.prisma;
    if (typeof client.notificationHookEvent?.create !== 'function') {
      return null;
    }

    const sanitizedPayload: Record<string, unknown> = {
      ...input.payload,
      hookVersion: 1,
      provider: 'firebase_pending',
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
        status: 'PREPARED_NO_PROVIDER',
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
        payload: {
          startAtUtc: session.startAt.toISOString(),
          timezone: session.timezone,
          accessType: session.accessType,
        },
        scheduledFor: null,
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
        payload: {
          startAtUtc: session.startAt.toISOString(),
          timezone: session.timezone,
        },
        scheduledFor: reminderAt,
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
        payload: {
          reason: session.reason ? session.reason.slice(0, 200) : null,
        },
      },
      tx,
    );
  }
}
