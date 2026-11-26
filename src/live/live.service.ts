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
import {
  LiveSessionAccessType,
  LiveSessionStatus,
  PublicationStatus,
  RegistrationStatus,
} from '../generated/prisma/client.js';

@Injectable()
export class LiveService {
  constructor(private readonly prisma: PrismaService) {}

  async listPublishedSessions(query: QueryLiveSessionsDto): Promise<PaginatedResult<unknown>> {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 20;
    const skip = (page - 1) * pageSize;

    const where: Record<string, unknown> = {
      publicationStatus: PublicationStatus.PUBLISHED,
    };

    if (query.status) {
      where['sessionStatus'] = query.status;
    }

    if (query.from || query.to) {
      const startAtCondition: Record<string, Date> = {};
      if (query.from) {
        startAtCondition['gte'] = new Date(query.from);
      }
      if (query.to) {
        startAtCondition['lte'] = new Date(query.to);
      }
      where['startAt'] = startAtCondition;
    }

    const [sessions, total] = await Promise.all([
      this.prisma.liveSession.findMany({
        where,
        skip,
        take: pageSize,
        orderBy: { startAt: 'asc' },
        select: {
          id: true,
          title: true,
          slug: true,
          description: true,
          instructorName: true,
          startAt: true,
          endAt: true,
          durationMinutes: true,
          capacity: true,
          accessType: true,
          sessionStatus: true,
          courseId: true,
          priceMinor: true,
          currency: true,
          _count: {
            select: {
              registrations: {
                where: { status: RegistrationStatus.REGISTERED },
              },
            },
          },
        },
      }),
      this.prisma.liveSession.count({ where }),
    ]);

    const items = sessions.map((session) => ({
      id: session.id,
      title: session.title,
      slug: session.slug,
      description: session.description,
      instructorName: session.instructorName,
      startAt: session.startAt,
      endAt: session.endAt,
      durationMinutes: session.durationMinutes,
      capacity: session.capacity,
      accessType: session.accessType,
      sessionStatus: session.sessionStatus,
      courseId: session.courseId,
      priceMinor: session.priceMinor,
      currency: session.currency,
      registeredCount: session._count.registrations,
    }));

    return { items, total, page, pageSize };
  }

  async getPublishedSessionById(sessionId: string, userId?: string) {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId);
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
        instructorName: true,
        startAt: true,
        endAt: true,
        durationMinutes: true,
        capacity: true,
        accessType: true,
        sessionStatus: true,
        courseId: true,
        priceMinor: true,
        currency: true,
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

    return {
      id: session.id,
      title: session.title,
      slug: session.slug,
      description: session.description,
      instructorName: session.instructorName,
      startAt: session.startAt,
      endAt: session.endAt,
      durationMinutes: session.durationMinutes,
      capacity: session.capacity,
      accessType: session.accessType,
      sessionStatus: session.sessionStatus,
      courseId: session.courseId,
      priceMinor: session.priceMinor,
      currency: session.currency,
      registeredCount: session._count.registrations,
      isRegistered: userRegistration?.status === RegistrationStatus.REGISTERED,
      registration: userRegistration?.status === RegistrationStatus.REGISTERED ? userRegistration : null,
    };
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

      // 2. Enforce access rules
      if (session.accessType === LiveSessionAccessType.ENROLLMENT_RESTRICTED) {
        if (!session.courseId) {
          throw new BadRequestException('Restricted session missing course reference');
        }

        const enrollment = await tx.enrollment.findUnique({
          where: {
            userId_courseId: {
              userId,
              courseId: session.courseId,
            },
          },
        });

        if (!enrollment || enrollment.enrollmentStatus !== 'ACTIVE') {
          throw new ForbiddenException('Access restricted: Enrolled course students only');
        }
      } else if (session.accessType === LiveSessionAccessType.PAID) {
        throw new ForbiddenException('Paid live class registration requires verified payment checkout');
      }

      // 3. Check capacity under lock
      const registeredCount = await tx.liveSessionRegistration.count({
        where: {
          sessionId,
          status: RegistrationStatus.REGISTERED,
        },
      });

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

      if (registeredCount >= session.capacity) {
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

      // 5. Seed foundation reminder preference (60 minutes prior)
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
