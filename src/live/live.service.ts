import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  ConflictException,
} from '@nestjs/common';
import { PrismaService } from '../database/prisma.service.js';
import { QueryLiveSessionsDto } from './dto/query-live-sessions.dto.js';
import { RegisterSessionDto } from './dto/register-session.dto.js';
import { PaginatedResult } from '../bookings/bookings.service.js';
import { NotificationHooksService } from '../notifications/notification-hooks.service.js';
import { ZoomService } from '../zoom/zoom.service.js';
import {
  LiveSessionAccessType,
  LiveSessionStatus,
  PublicationStatus,
  RegistrationStatus,
  type Prisma,
} from '../generated/prisma/client.js';

const JOIN_EARLY_WINDOW_MS = 15 * 60_000;

@Injectable()
export class LiveService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationHooksService,
    private readonly zoom: ZoomService,
  ) {}

  private async evaluateEligibility(
    tx: Prisma.TransactionClient | PrismaService,
    session: {
      id: string;
      accessType: LiveSessionAccessType;
      courseId: string | null;
    },
    userId?: string,
  ): Promise<{ eligible: boolean; reason: string | null }> {
    if (!userId) {
      return {
        eligible: session.accessType === LiveSessionAccessType.FREE,
        reason: session.accessType === LiveSessionAccessType.FREE ? null : 'Sign in required to verify access',
      };
    }

    if (session.accessType === LiveSessionAccessType.FREE) {
      return { eligible: true, reason: null };
    }

    const granted = await tx.liveSessionParticipant.findUnique({
      where: { sessionId_userId: { sessionId: session.id, userId } },
      select: { id: true },
    });
    if (granted) {
      return { eligible: true, reason: null };
    }

    if (session.accessType === LiveSessionAccessType.ENROLLMENT_RESTRICTED) {
      if (!session.courseId) {
        return { eligible: false, reason: 'Restricted session missing course reference' };
      }
      const enrollment = await tx.enrollment.findUnique({
        where: { userId_courseId: { userId, courseId: session.courseId } },
      });
      if (enrollment && enrollment.enrollmentStatus === 'ACTIVE' && (!enrollment.expiresAt || enrollment.expiresAt > new Date())) {
        return { eligible: true, reason: null };
      }
      return { eligible: false, reason: 'Access restricted: Enrolled course students only' };
    }

    if (session.accessType === LiveSessionAccessType.PAID) {
      const paidOrder = await tx.paymentOrder.findFirst({
        where: {
          userId,
          liveSessionId: session.id,
          purpose: 'LIVE_SESSION',
          verifiedAt: { not: null },
          fulfilledAt: { not: null },
          status: 'CAPTURED',
        },
        select: { id: true },
      });
      if (paidOrder) {
        return { eligible: true, reason: null };
      }
      return { eligible: false, reason: 'Paid live class registration requires verified payment checkout' };
    }

    if (session.accessType === LiveSessionAccessType.INVITE_ONLY) {
      return { eligible: false, reason: 'Access restricted: Eligible invited participants only' };
    }

    return { eligible: false, reason: 'Access restricted' };
  }

  private computeCanJoin(
    session: {
      sessionStatus: LiveSessionStatus;
      startAt: Date;
      endAt: Date;
      zoomMeetingId?: string | null;
      zoomJoinUrl: string | null;
      externalSessionReference: string | null;
    },
    eligible: boolean,
    now: Date,
  ): boolean {
    if (!eligible) return false;
    if (session.sessionStatus === LiveSessionStatus.CANCELLED) return false;
    if (session.sessionStatus === LiveSessionStatus.COMPLETED || session.endAt <= now) return false;
    if (!session.zoomMeetingId && !session.zoomJoinUrl && !session.externalSessionReference) return false;
    if (session.sessionStatus === LiveSessionStatus.LIVE) return true;
    return now.getTime() >= session.startAt.getTime() - JOIN_EARLY_WINDOW_MS;
  }

  async listPublishedSessions(
    query: QueryLiveSessionsDto,
    userId?: string,
  ): Promise<PaginatedResult<unknown>> {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 20;
    const skip = (page - 1) * pageSize;
    const now = new Date();

    const where: Prisma.LiveSessionWhereInput = {
      publicationStatus: PublicationStatus.PUBLISHED,
    };

    if (query.status) {
      where.sessionStatus = query.status;
    } else if (query.timeframe === 'upcoming') {
      where.sessionStatus = { in: [LiveSessionStatus.SCHEDULED, LiveSessionStatus.LIVE] };
      where.endAt = { gte: now };
    } else if (query.timeframe === 'completed') {
      where.OR = [
        { sessionStatus: LiveSessionStatus.COMPLETED },
        { sessionStatus: LiveSessionStatus.SCHEDULED, endAt: { lt: now } },
      ];
    } else if (query.timeframe === 'cancelled') {
      where.sessionStatus = LiveSessionStatus.CANCELLED;
    } else if (query.timeframe === 'past') {
      where.OR = [
        { sessionStatus: { in: [LiveSessionStatus.COMPLETED, LiveSessionStatus.CANCELLED] } },
        { endAt: { lt: now } },
      ];
    }

    if (query.from || query.to) {
      const startAtCondition: Prisma.DateTimeFilter = {};
      if (query.from) startAtCondition.gte = new Date(query.from);
      if (query.to) startAtCondition.lte = new Date(query.to);
      where.startAt = startAtCondition;
    }

    const [sessions, total] = await Promise.all([
      this.prisma.liveSession.findMany({
        where,
        skip,
        take: pageSize,
        orderBy: { startAt: query.timeframe === 'completed' || query.timeframe === 'past' ? 'desc' : 'asc' },
        select: {
          id: true,
          title: true,
          slug: true,
          description: true,
          thumbnailReference: true,
          instructorName: true,
          coachSubtitle: true,
          joiningNote: true,
          startAt: true,
          endAt: true,
          timezone: true,
          durationMinutes: true,
          capacity: true,
          accessType: true,
          sessionStatus: true,
          courseId: true,
          priceMinor: true,
          currency: true,
          zoomMeetingId: true,
          zoomJoinUrl: true,
          externalSessionReference: true,
          cancelledAt: true,
          cancellationReason: true,
          _count: {
            select: {
              registrations: {
                where: { status: RegistrationStatus.REGISTERED },
              },
            },
          },
          ...(userId
            ? {
                registrations: {
                  where: { userId },
                  select: { status: true },
                },
              }
            : {}),
        },
      }),
      this.prisma.liveSession.count({ where }),
    ]);

    const items = await Promise.all(
      sessions.map(async (session) => {
        const eligibility = await this.evaluateEligibility(this.prisma, session, userId);
        const isRegistered =
          userId !== undefined &&
          Array.isArray((session as { registrations?: Array<{ status: RegistrationStatus }> }).registrations) &&
          (session as { registrations?: Array<{ status: RegistrationStatus }> }).registrations![0]?.status ===
            RegistrationStatus.REGISTERED;

        // Sensitive fields (mediaProvider, externalSessionReference, zoomJoinUrl, zoomStartUrl)
        // are intentionally omitted from public listing payloads.
        return {
          id: session.id,
          title: session.title,
          slug: session.slug,
          description: session.description,
          thumbnailReference: session.thumbnailReference,
          instructorName: session.instructorName,
          coachSubtitle: session.coachSubtitle,
          joiningNote: session.joiningNote,
          startAt: session.startAt,
          endAt: session.endAt,
          timezone: session.timezone,
          durationMinutes: session.durationMinutes,
          capacity: session.capacity,
          accessType: session.accessType,
          sessionStatus: session.sessionStatus,
          courseId: session.courseId,
          priceMinor: session.priceMinor,
          currency: session.currency,
          cancelledAt: session.cancelledAt,
          cancellationReason: session.cancellationReason,
          hasMeetingLink: Boolean(
            session.zoomMeetingId || session.zoomJoinUrl || session.externalSessionReference,
          ),
          registeredCount: session._count.registrations,
          ...(userId
            ? {
                isRegistered,
                isEligible: eligibility.eligible,
                canJoin: this.computeCanJoin(session, eligibility.eligible, now),
              }
            : {}),
        };
      }),
    );

    return { items, total, page, pageSize };
  }

  async getPublishedSessionById(sessionId: string, userId?: string) {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId);
    const now = new Date();
    const session = await this.prisma.liveSession.findFirst({
      where: {
        ...(isUuid ? { id: sessionId } : { slug: sessionId }),
        publicationStatus: PublicationStatus.PUBLISHED,
      },
      select: {
        id: true,
        title: true,
        slug: true,
        description: true,
        thumbnailReference: true,
        instructorName: true,
        coachSubtitle: true,
        joiningNote: true,
        startAt: true,
        endAt: true,
        timezone: true,
        durationMinutes: true,
        capacity: true,
        accessType: true,
        sessionStatus: true,
        courseId: true,
        priceMinor: true,
        currency: true,
        zoomMeetingId: true,
        zoomJoinUrl: true,
        externalSessionReference: true,
        cancelledAt: true,
        cancellationReason: true,
        _count: {
          select: {
            registrations: {
              where: { status: RegistrationStatus.REGISTERED },
            },
          },
        },
        ...(userId
          ? {
              registrations: {
                where: { userId },
                select: {
                  id: true,
                  status: true,
                  reminderEnabled: true,
                  registeredAt: true,
                },
              },
            }
          : {}),
      },
    });

    if (!session) {
      throw new NotFoundException('Live session not found');
    }

    const userRegistration = session.registrations?.[0] ?? null;
    const eligibility = await this.evaluateEligibility(this.prisma, session, userId);

    return {
      id: session.id,
      title: session.title,
      slug: session.slug,
      description: session.description,
      thumbnailReference: session.thumbnailReference,
      instructorName: session.instructorName,
      coachSubtitle: session.coachSubtitle,
      joiningNote: session.joiningNote,
      startAt: session.startAt,
      endAt: session.endAt,
      timezone: session.timezone,
      durationMinutes: session.durationMinutes,
      capacity: session.capacity,
      accessType: session.accessType,
      sessionStatus: session.sessionStatus,
      courseId: session.courseId,
      priceMinor: session.priceMinor,
      currency: session.currency,
      cancelledAt: session.cancelledAt,
      cancellationReason: session.cancellationReason,
      hasMeetingLink: Boolean(
        session.zoomMeetingId || session.zoomJoinUrl || session.externalSessionReference,
      ),
      registeredCount: session._count.registrations,
      isRegistered: userRegistration?.status === RegistrationStatus.REGISTERED,
      registration: userRegistration?.status === RegistrationStatus.REGISTERED ? userRegistration : null,
      isEligible: eligibility.eligible,
      eligibilityReason: eligibility.reason,
      canJoin: this.computeCanJoin(session, eligibility.eligible, now),
    };
  }

  async joinSession(userId: string, sessionId: string) {
    const now = new Date();
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId);

    return this.prisma.$transaction(async (tx) => {
      const session = await tx.liveSession.findFirst({
        where: {
          ...(isUuid ? { id: sessionId } : { slug: sessionId }),
          publicationStatus: PublicationStatus.PUBLISHED,
        },
      });

      if (!session) {
        throw new NotFoundException('Live session not found');
      }

      if (session.sessionStatus === LiveSessionStatus.CANCELLED) {
        throw new BadRequestException('This live session has been cancelled');
      }

      if (session.sessionStatus === LiveSessionStatus.COMPLETED || session.endAt <= now) {
        throw new BadRequestException('This live session has already ended');
      }

      const eligibility = await this.evaluateEligibility(tx, session, userId);
      if (!eligibility.eligible) {
        throw new ForbiddenException(eligibility.reason ?? 'You are not eligible to join this live session');
      }

      const existingRegistration = await tx.liveSessionRegistration.findUnique({
        where: { userId_sessionId: { userId, sessionId: session.id } },
      });

      if (!existingRegistration || existingRegistration.status !== RegistrationStatus.REGISTERED) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('live_session_register_' || ${session.id}))`;
        const [registeredCount, reservedByOthers] = await Promise.all([
          tx.liveSessionRegistration.count({
            where: { sessionId: session.id, status: RegistrationStatus.REGISTERED },
          }),
          tx.seatReservation.count({
            where: { sessionId: session.id, status: 'RESERVED', expiresAt: { gt: now }, userId: { not: userId } },
          }),
        ]);
        if (registeredCount + reservedByOthers >= session.capacity) {
          throw new ConflictException('This live class has reached maximum attendee capacity');
        }
        await tx.liveSessionRegistration.upsert({
          where: { userId_sessionId: { userId, sessionId: session.id } },
          create: {
            userId,
            sessionId: session.id,
            status: RegistrationStatus.REGISTERED,
            reminderEnabled: true,
            registeredAt: now,
          },
          update: {
            status: RegistrationStatus.REGISTERED,
            cancelledAt: null,
            registeredAt: now,
          },
        });
      }

      if (
        session.sessionStatus !== LiveSessionStatus.LIVE &&
        now.getTime() < session.startAt.getTime() - JOIN_EARLY_WINDOW_MS
      ) {
        throw new BadRequestException(
          'Meeting room opens 15 minutes before the scheduled start time',
        );
      }

      const profile = await tx.userProfile.findUnique({
        where: { userId },
        select: { name: true },
      });

      const sdkAuth = this.zoom.generateMeetingSdkJoinPayload({
        meetingIdOrUrl: session.zoomMeetingId ?? session.zoomJoinUrl ?? session.externalSessionReference,
        passcode: session.zoomPasscode,
        displayName: profile?.name,
        customMeetingTitle: session.title,
      });

      // Strictly return embedded SDK participant credentials only;
      // never expose joinUrl, zoomStartUrl, host URLs, or SDK secrets.
      return {
        sessionId: session.id,
        title: session.title,
        coachSubtitle: session.coachSubtitle,
        joiningNote: session.joiningNote,
        startAt: session.startAt,
        endAt: session.endAt,
        timezone: session.timezone,
        sessionStatus: session.sessionStatus,
        sdkAuth,
      };
    });
  }

  async register(userId: string, sessionId: string, dto: RegisterSessionDto) {
    const now = new Date();

    return this.prisma.$transaction(async (tx) => {
      // 1. Transaction-level advisory lock on session to serialize concurrent registrations
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('live_session_register_' || ${sessionId}))`;

      const session = await tx.liveSession.findUnique({
        where: { id: sessionId },
      });

      if (!session || session.publicationStatus !== PublicationStatus.PUBLISHED) {
        throw new NotFoundException('Live session not found');
      }

      if (session.sessionStatus === LiveSessionStatus.CANCELLED) {
        throw new BadRequestException('Cannot register for a cancelled live session');
      }

      if (session.sessionStatus === LiveSessionStatus.COMPLETED || session.endAt <= now) {
        throw new BadRequestException('Cannot register for a completed or past live session');
      }

      // 2. Enforce access rules (including explicit participant grants and verified paid orders)
      const eligibility = await this.evaluateEligibility(tx, session, userId);
      if (!eligibility.eligible) {
        if (
          session.accessType === LiveSessionAccessType.ENROLLMENT_RESTRICTED &&
          !session.courseId
        ) {
          throw new BadRequestException('Restricted session missing course reference');
        }
        throw new ForbiddenException(eligibility.reason ?? 'Access restricted');
      }

      // 3. Check capacity under lock (including active checkout seat holds by other users)
      const [registeredCount, reservedByOthers] = await Promise.all([
        tx.liveSessionRegistration.count({
          where: {
            sessionId,
            status: RegistrationStatus.REGISTERED,
          },
        }),
        tx.seatReservation.count({
          where: {
            sessionId,
            status: 'RESERVED',
            expiresAt: { gt: now },
            userId: { not: userId },
          },
        }),
      ]);

      const existingRegistration = await tx.liveSessionRegistration.findUnique({
        where: {
          userId_sessionId: {
            userId,
            sessionId,
          },
        },
      });

      if (existingRegistration && existingRegistration.status === RegistrationStatus.REGISTERED) {
        return existingRegistration;
      }

      if (registeredCount + reservedByOthers >= session.capacity) {
        throw new ConflictException('This live class has reached maximum attendee capacity');
      }

      // 4. Create or reactivate registration
      const registration = await tx.liveSessionRegistration.upsert({
        where: {
          userId_sessionId: {
            userId,
            sessionId,
          },
        },
        create: {
          userId,
          sessionId,
          status: RegistrationStatus.REGISTERED,
          reminderEnabled: dto.reminderEnabled ?? true,
          registeredAt: now,
        },
        update: {
          status: RegistrationStatus.REGISTERED,
          reminderEnabled: dto.reminderEnabled ?? true,
          cancelledAt: null,
          registeredAt: now,
        },
      });

      // 5. Seed foundation reminder preference (60 minutes prior) & future FCM reminder hook
      if (dto.reminderEnabled !== false) {
        const reminderInstant = new Date(session.startAt.getTime() - 60 * 60 * 1000);
        if (reminderInstant > now) {
          const existingReminder = await tx.reminderPreference.findFirst({
            where: {
              userId,
              entityType: 'LIVE_SESSION',
              entityId: sessionId,
            },
          });

          if (existingReminder) {
            await tx.reminderPreference.update({
              where: { id: existingReminder.id },
              data: {
                isEnabled: true,
                scheduledFor: reminderInstant,
                status: 'PENDING',
              },
            });
          } else {
            await tx.reminderPreference.create({
              data: {
                userId,
                entityType: 'LIVE_SESSION',
                entityId: sessionId,
                minutesBefore: 60,
                channel: 'IN_APP',
                isEnabled: true,
                scheduledFor: reminderInstant,
                status: 'PENDING',
              },
            });
          }

          await this.notifications.prepareLiveSessionReminder(
            {
              id: session.id,
              title: session.title,
              startAt: session.startAt,
              timezone: session.timezone,
            },
            reminderInstant,
            tx,
          );
        }
      }

      return registration;
    });
  }

  async cancelRegistration(userId: string, sessionId: string) {
    return this.prisma.$transaction(async (tx) => {
      const registration = await tx.liveSessionRegistration.findUnique({
        where: {
          userId_sessionId: {
            userId,
            sessionId,
          },
        },
      });

      if (!registration || registration.status === RegistrationStatus.CANCELLED) {
        return { success: true, message: 'Registration cancelled' };
      }

      await tx.liveSessionRegistration.update({
        where: {
          userId_sessionId: {
            userId,
            sessionId,
          },
        },
        data: {
          status: RegistrationStatus.CANCELLED,
          cancelledAt: new Date(),
        },
      });

      // Invalidate reminder preferences
      await tx.reminderPreference.updateMany({
        where: {
          userId,
          entityType: 'LIVE_SESSION',
          entityId: sessionId,
          status: 'PENDING',
        },
        data: {
          status: 'CANCELLED',
        },
      });

      return { success: true, message: 'Registration cancelled' };
    });
  }
}
