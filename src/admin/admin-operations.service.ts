import { randomBytes } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Prisma, User } from '../generated/prisma/client.js';
import { PrismaService } from '../database/prisma.service.js';
import { maskPhone } from '../auth/permissions.js';
import { AuditService } from './audit.service.js';
import { IntegrationsHealthService } from './integrations-health.service.js';
import { inspectRazorpayConfiguration } from '../payments/razorpay-config.js';
import { inspectDistributionConfiguration } from '../payments/distribution-config.js';
import { computeOrderPaymentStatus } from '../payments/payment-status.js';
import { AvailabilityService } from '../bookings/availability.service.js';
import { ZoomService } from '../zoom/zoom.service.js';
import { FirebaseAdminService } from '../notifications/firebase-admin.service.js';
import { NotificationHooksService } from '../notifications/notification-hooks.service.js';
import type {
  AdminBookingsQueryDto,
  AdminCancelLiveSessionDto,
  AdminConfigureParticipantsDto,
  AdminCreateConsultationDto,
  AdminCreateLiveSessionDto,
  AdminLiveSessionsQueryDto,
  AdminPageQueryDto,
  AdminPaymentsQueryDto,
  AdminRescheduleBookingDto,
  AdminUpdateBookingStatusDto,
  AdminUpdateConsultationDto,
  AdminUpdateLiveSessionDto,
  AdminZoomMeetingsQueryDto,
} from './admin.dto.js';

@Injectable()
export class AdminOperationsService {
  private readonly logger = new Logger(AdminOperationsService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
    private readonly zoom: ZoomService,
    private readonly notifications: NotificationHooksService,
    private readonly firebaseAdmin: FirebaseAdminService,
    private readonly availability: AvailabilityService,
    private readonly integrations: IntegrationsHealthService,
  ) {}

  async listConsultationServices() {
    const items = await this.prisma.consultationService.findMany({
      orderBy: [{ isActive: 'desc' }, { title: 'asc' }],
      include: { _count: { select: { bookings: true } } },
    });
    const rules = await this.prisma.availabilityRule.findMany({
      orderBy: [{ dayOfWeek: 'asc' }, { startTime: 'asc' }],
    });
    const overrides = await this.prisma.availabilityOverride.findMany({
      orderBy: { overrideDate: 'desc' },
      take: 30,
    });
    return { services: items, availabilityRules: rules, availabilityOverrides: overrides };
  }

  async createConsultationService(actor: User, dto: AdminCreateConsultationDto, requestId: string) {
    const existing = await this.prisma.consultationService.findUnique({ where: { slug: dto.slug } });
    if (existing) throw new ConflictException('Consultation service slug already exists');

    const created = await this.prisma.consultationService.create({
      data: {
        title: dto.title.trim(),
        slug: dto.slug.trim(),
        description: dto.description.trim(),
        durationMinutes: dto.durationMinutes,
        priceMinor: dto.priceMinor,
        isActive: dto.isActive ?? true,
      },
    });

    await this.audit.record({
      actorUserId: actor.id,
      actorRole: actor.role,
      actionType: 'CONSULTATION_CREATE',
      targetResource: 'consultation_service',
      targetId: created.id,
      updatedValues: { title: created.title, priceMinor: created.priceMinor, isActive: created.isActive },
      result: 'SUCCESS',
      requestId,
    });
    return created;
  }

  async updateConsultationService(
    actor: User,
    id: string,
    dto: AdminUpdateConsultationDto,
    requestId: string,
  ) {
    const existing = await this.prisma.consultationService.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Consultation service not found');

    const updated = await this.prisma.consultationService.update({
      where: { id },
      data: {
        ...(dto.title !== undefined ? { title: dto.title.trim() } : {}),
        ...(dto.description !== undefined ? { description: dto.description.trim() } : {}),
        ...(dto.durationMinutes !== undefined ? { durationMinutes: dto.durationMinutes } : {}),
        ...(dto.priceMinor !== undefined ? { priceMinor: dto.priceMinor } : {}),
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
      },
    });
    await this.audit.record({
      actorUserId: actor.id,
      actorRole: actor.role,
      actionType: 'CONSULTATION_UPDATE',
      targetResource: 'consultation_service',
      targetId: id,
      previousValues: { priceMinor: existing.priceMinor, isActive: existing.isActive },
      updatedValues: { priceMinor: updated.priceMinor, isActive: updated.isActive },
      result: 'SUCCESS',
      requestId,
    });
    return updated;
  }

  async listBookings(query: AdminBookingsQueryDto) {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 20;
    const fromDate = query.from ? new Date(query.from) : undefined;
    const toDate = query.to ? new Date(query.to) : undefined;
    if (fromDate && isNaN(fromDate.getTime())) throw new BadRequestException('Invalid from date');
    if (toDate && isNaN(toDate.getTime())) throw new BadRequestException('Invalid to date');

    const where: Prisma.BookingWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.consultationServiceId ? { consultationServiceId: query.consultationServiceId } : {}),
      ...(fromDate || toDate
        ? {
            startAt: {
              ...(fromDate ? { gte: fromDate } : {}),
              ...(toDate ? { lte: toDate } : {}),
            },
          }
        : {}),
      ...(query.search
        ? {
            OR: [
              { user: { phone: { contains: query.search, mode: 'insensitive' } } },
              { user: { profile: { is: { name: { contains: query.search, mode: 'insensitive' } } } } },
              { service: { title: { contains: query.search, mode: 'insensitive' } } },
            ],
          }
        : {}),
    };

    const [items, total] = await Promise.all([
      this.prisma.booking.findMany({
        where,
        orderBy: [{ startAt: 'desc' }, { id: 'asc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: {
          service: { select: { id: true, title: true, durationMinutes: true } },
          user: { select: { id: true, phone: true, profile: { select: { name: true } } } },
        },
      }),
      this.prisma.booking.count({ where }),
    ]);

    return {
      items: items.map((b) => ({
        id: b.id,
        startAt: b.startAt,
        endAt: b.endAt,
        status: b.status,
        paymentStatus: b.paymentStatus,
        priceMinorSnapshot: b.priceMinorSnapshot,
        currency: b.currency,
        expiresAt: b.expiresAt,
        cancellationReason: b.cancellationReason,
        clientNotes: b.clientNotes,
        rescheduledFromId: b.rescheduledFromId,
        hasZoomMeeting: Boolean(b.zoomMeetingId),
        zoomMeetingId: b.zoomMeetingId,
        zoomJoinUrl: b.zoomJoinUrl,
        zoomMeetingStatus: b.zoomMeetingStatus,
        zoomSyncError: b.zoomSyncError,
        service: b.service,
        client: {
          id: b.user.id,
          name: b.user.profile?.name ?? 'Guest',
          phoneMasked: maskPhone(b.user.phone),
        },
        createdAt: b.createdAt,
      })),
      total,
      page,
      pageSize,
    };
  }

  async getBookingDetail(bookingId: string) {
    const b = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        service: {
          select: {
            id: true,
            title: true,
            slug: true,
            durationMinutes: true,
            priceMinor: true,
            currency: true,
            bookingType: true,
          },
        },
        user: {
          select: {
            id: true,
            phone: true,
            status: true,
            profile: { select: { name: true, email: true } },
          },
        },
        paymentOrders: {
          orderBy: { createdAt: 'desc' },
          take: 10,
          select: {
            id: true,
            provider: true,
            providerOrderId: true,
            amountMinor: true,
            currency: true,
            status: true,
            verifiedAt: true,
            fulfilledAt: true,
            createdAt: true,
          },
        },
      },
    });
    if (!b) throw new NotFoundException('Booking not found');

    return {
      id: b.id,
      startAt: b.startAt,
      endAt: b.endAt,
      status: b.status,
      paymentStatus: b.paymentStatus,
      priceMinorSnapshot: b.priceMinorSnapshot,
      currency: b.currency,
      expiresAt: b.expiresAt,
      cancellationReason: b.cancellationReason,
      cancelledAt: b.cancelledAt,
      rescheduledFromId: b.rescheduledFromId,
      clientNotes: b.clientNotes,
      hasZoomMeeting: Boolean(b.zoomMeetingId),
      zoomMeetingId: b.zoomMeetingId,
      zoomJoinUrl: b.zoomJoinUrl,
      zoomMeetingStatus: b.zoomMeetingStatus,
      zoomSyncError: b.zoomSyncError,
      zoomLastSyncedAt: b.zoomLastSyncedAt,
      service: b.service,
      client: {
        id: b.user.id,
        name: b.user.profile?.name ?? 'Guest',
        phoneMasked: maskPhone(b.user.phone),
        status: b.user.status,
      },
      paymentOrders: b.paymentOrders,
      createdAt: b.createdAt,
      updatedAt: b.updatedAt,
    };
  }

  async rescheduleBooking(
    actor: User,
    bookingId: string,
    dto: AdminRescheduleBookingDto,
    requestId: string,
  ) {
    const newStartAt = new Date(dto.newStartAt);
    if (isNaN(newStartAt.getTime())) {
      throw new BadRequestException('Invalid newStartAt timestamp');
    }

    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('booking_schedule_lock'))`;
      const booking = await tx.booking.findUnique({
        where: { id: bookingId },
        include: { service: true },
      });
      if (!booking) throw new NotFoundException('Booking not found');
      if (booking.status !== 'CONFIRMED' && booking.status !== 'PENDING_PAYMENT') {
        throw new BadRequestException('Only confirmed or pending-payment bookings can be rescheduled');
      }

      const now = new Date();
      const newEndAt = new Date(newStartAt.getTime() + booking.service.durationMinutes * 60_000);
      const overlapping = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM bookings
        WHERE id != ${bookingId}::uuid
          AND status IN ('CONFIRMED', 'PENDING_PAYMENT')
          AND (status != 'PENDING_PAYMENT' OR expires_at > ${now})
          AND start_at < ${newEndAt}
          AND end_at > ${newStartAt}
        FOR UPDATE
      `;
      if (overlapping.length > 0) {
        throw new ConflictException('The requested rescheduling slot is already taken');
      }

      const isAvailable = await this.availability.validateSlotAvailability(
        booking.consultationServiceId,
        newStartAt,
        newEndAt,
        bookingId,
        tx,
      );
      if (!isAvailable) {
        throw new ConflictException(
          'The requested rescheduling slot is outside standard availability or has a conflict',
        );
      }

      let syncedZoom: Awaited<ReturnType<ZoomService['updateMeeting']>> | null = null;
      let zoomSyncError: string | null = null;
      if (booking.zoomMeetingId && this.zoom.isEnabled()) {
        try {
          syncedZoom = await this.zoom.updateMeeting(booking.zoomMeetingId, {
            startAt: newStartAt,
            durationMinutes: booking.service.durationMinutes,
            timezone: 'Asia/Kolkata',
          });
        } catch (err) {
          zoomSyncError = err instanceof Error ? err.message.slice(0, 300) : 'Zoom reschedule sync failed';
        }
      }

      const updated = await tx.booking.update({
        where: { id: bookingId },
        data: {
          startAt: newStartAt,
          endAt: newEndAt,
          rescheduledFromId: booking.id,
          ...(syncedZoom
            ? {
                zoomJoinUrl: syncedZoom.joinUrl,
                ...(syncedZoom.password !== undefined ? { zoomPasscode: syncedZoom.password } : {}),
                ...(syncedZoom.startUrl ? { zoomStartUrl: syncedZoom.startUrl } : {}),
                zoomLastSyncedAt: now,
                zoomSyncError: null,
              }
            : zoomSyncError
              ? { zoomSyncError, zoomLastSyncedAt: now }
              : {}),
        },
      });

      const reminderInstant = new Date(newStartAt.getTime() - 60 * 60 * 1000);
      if (reminderInstant > now) {
        await tx.reminderPreference.updateMany({
          where: { entityType: 'BOOKING', entityId: bookingId, status: 'PENDING' },
          data: { scheduledFor: reminderInstant },
        });
      }

      if (updated.status === 'CONFIRMED' && booking.startAt.getTime() !== newStartAt.getTime()) {
        await this.notifications.prepareBookingRescheduled(
          {
            id: bookingId,
            userId: booking.userId,
            serviceTitle: booking.service.title,
            previousStartAt: booking.startAt,
            newStartAt,
          },
          tx,
        );
      }

      await this.audit.record(
        {
          actorUserId: actor.id,
          actorRole: actor.role,
          actionType: 'BOOKING_RESCHEDULE',
          targetResource: 'booking',
          targetId: bookingId,
          previousValues: { startAt: booking.startAt, endAt: booking.endAt },
          updatedValues: {
            startAt: updated.startAt,
            endAt: updated.endAt,
            reason: dto.reason?.trim() || null,
          },
          result: 'SUCCESS',
          requestId,
        },
        tx,
      );

      return this.sanitizeBookingForAdmin(updated);
    });
  }

  async updateBookingStatus(
    actor: User,
    bookingId: string,
    dto: AdminUpdateBookingStatusDto,
    requestId: string,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const booking = await tx.booking.findUnique({
        where: { id: bookingId },
        include: { service: { select: { title: true } } },
      });
      if (!booking) throw new NotFoundException('Booking not found');

      if (
        (dto.status === 'CONFIRMED' || dto.status === 'COMPLETED') &&
        booking.priceMinorSnapshot > 0 &&
        booking.paymentStatus !== 'PAID'
      ) {
        throw new BadRequestException(
          'Cannot confirm or complete an unpaid paid consultation booking without verified payment.',
        );
      }

      if (booking.status === 'EXPIRED' && dto.status !== 'CANCELLED') {
        throw new BadRequestException('Expired reservations cannot be confirmed');
      }

      const updated = await tx.booking.update({
        where: { id: bookingId },
        data: {
          status: dto.status,
          ...(dto.status === 'CANCELLED'
            ? {
                cancelledAt: new Date(),
                cancellationReason: dto.reason?.trim() || 'Cancelled by administrator',
              }
            : {}),
        },
      });

      if (dto.status === 'CANCELLED') {
        await tx.reminderPreference.updateMany({
          where: { entityType: 'BOOKING', entityId: bookingId, status: 'PENDING' },
          data: { status: 'CANCELLED' },
        });
        await this.notifications.prepareBookingCancelled(
          {
            id: bookingId,
            userId: booking.userId,
            serviceTitle: booking.service.title,
            reason: dto.reason?.trim() || 'Cancelled by administrator',
          },
          tx,
        );
      } else if (dto.status === 'CONFIRMED' && booking.status !== 'CONFIRMED') {
        await this.notifications.prepareBookingConfirmed(
          {
            id: bookingId,
            userId: booking.userId,
            serviceTitle: booking.service.title,
            startAt: booking.startAt,
          },
          tx,
        );
      }

      if (dto.status === 'CANCELLED' && booking.zoomMeetingId && this.zoom.isEnabled()) {
        try {
          await this.zoom.cancelMeeting(booking.zoomMeetingId);
          await tx.booking.update({
            where: { id: bookingId },
            data: { zoomMeetingStatus: 'CANCELLED', zoomLastSyncedAt: new Date(), zoomSyncError: null },
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message.slice(0, 300) : 'Zoom cancellation failed';
          await tx.booking.update({
            where: { id: bookingId },
            data: { zoomSyncError: msg, zoomLastSyncedAt: new Date() },
          });
        }
      }

      await this.audit.record(
        {
          actorUserId: actor.id,
          actorRole: actor.role,
          actionType: 'BOOKING_STATUS_UPDATE',
          targetResource: 'booking',
          targetId: bookingId,
          previousValues: { status: booking.status, paymentStatus: booking.paymentStatus },
          updatedValues: { status: updated.status, reason: dto.reason ?? null },
          result: 'SUCCESS',
          requestId,
        },
        tx,
      );

      return updated;
    });
  }

  private validateTimezone(tz?: string): string {
    const candidate = (tz ?? 'Asia/Kolkata').trim() || 'Asia/Kolkata';
    try {
      Intl.DateTimeFormat(undefined, { timeZone: candidate });
      return candidate;
    } catch {
      throw new BadRequestException('Invalid IANA timezone');
    }
  }

  private buildSlug(title: string, requestedSlug?: string): string {
    if (requestedSlug?.trim()) return requestedSlug.trim();
    const base = title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 180) || 'live-session';
    return `${base}-${randomBytes(3).toString('hex')}`;
  }

  private async verifyParticipantUsersExist(userIds: string[]): Promise<string[]> {
    const unique = Array.from(new Set(userIds));
    if (unique.length === 0) return [];
    const found = await this.prisma.user.findMany({
      where: { id: { in: unique } },
      select: { id: true },
    });
    if (found.length !== unique.length) {
      throw new BadRequestException('One or more eligible participant user IDs do not exist');
    }
    return unique;
  }

  private async recordZoomIntegrationFailure(
    operationName: string,
    sessionId: string,
    message: string,
    requestId: string,
  ): Promise<void> {
    if (typeof this.prisma.systemOperationEvent?.create !== 'function') return;
    await this.prisma.systemOperationEvent
      .create({
        data: {
          category: 'INTEGRATION',
          operationName,
          status: 'FAILED',
          sanitizedMessage: message.slice(0, 300),
          metadata: { sessionId },
          requestId,
        },
      })
      .catch(() => {});
  }

  private sanitizeSessionForAdmin<T extends { zoomMeetingId?: string | null; zoomStartUrl?: string | null; zoomPasscode?: string | null }>(
    session: T,
  ): Omit<T, 'zoomStartUrl' | 'zoomPasscode'> & { hasZoomMeeting: boolean; hasStartUrl: boolean } {
    const hasStartUrl = Boolean(session.zoomStartUrl);
    const hasZoomMeeting = Boolean(session.zoomMeetingId);
    const copy = { ...session } as Record<string, unknown>;
    delete copy['zoomStartUrl'];
    delete copy['zoomPasscode'];
    return {
      ...(copy as Omit<T, 'zoomStartUrl' | 'zoomPasscode'>),
      hasZoomMeeting,
      hasStartUrl,
    };
  }

  private sanitizeBookingForAdmin<T extends { zoomStartUrl?: string | null; zoomPasscode?: string | null }>(
    booking: T,
  ): Omit<T, 'zoomStartUrl' | 'zoomPasscode'> {
    const copy = { ...booking } as Record<string, unknown>;
    delete copy['zoomStartUrl'];
    delete copy['zoomPasscode'];
    return copy as Omit<T, 'zoomStartUrl' | 'zoomPasscode'>;
  }

  async listLiveSessions(query: AdminLiveSessionsQueryDto) {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 20;
    const now = new Date();
    const where: Prisma.LiveSessionWhereInput = {};

    if (query.sessionStatus) {
      where.sessionStatus = query.sessionStatus;
    } else if (query.filter === 'upcoming') {
      where.sessionStatus = { in: ['SCHEDULED', 'LIVE'] };
      where.endAt = { gte: now };
    } else if (query.filter === 'completed') {
      where.OR = [
        { sessionStatus: 'COMPLETED' },
        { sessionStatus: 'SCHEDULED', endAt: { lt: now } },
      ];
    } else if (query.filter === 'cancelled') {
      where.sessionStatus = 'CANCELLED';
    }

    if (query.search) {
      where.AND = [
        {
          OR: [
            { title: { contains: query.search, mode: 'insensitive' } },
            { description: { contains: query.search, mode: 'insensitive' } },
            { instructorName: { contains: query.search, mode: 'insensitive' } },
          ],
        },
      ];
    }

    const [items, total] = await Promise.all([
      this.prisma.liveSession.findMany({
        where,
        orderBy: [{ startAt: query.filter === 'completed' || query.filter === 'cancelled' ? 'desc' : 'asc' }, { id: 'asc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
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
          publicationStatus: true,
          mediaProvider: true,
          courseId: true,
          priceMinor: true,
          currency: true,
          zoomMeetingId: true,
          zoomJoinUrl: true,
          zoomMeetingStatus: true,
          zoomSyncError: true,
          zoomLastSyncedAt: true,
          zoomStartUrl: true,
          cancelledAt: true,
          cancellationReason: true,
          course: { select: { id: true, title: true } },
          _count: {
            select: {
              registrations: { where: { status: 'REGISTERED' } },
              eligibleParticipants: true,
            },
          },
        },
      }),
      this.prisma.liveSession.count({ where }),
    ]);

    return {
      zoomStatus: this.zoom.getConfigInspection(),
      items: items.map(({ _count, ...s }) => ({
        ...this.sanitizeSessionForAdmin(s),
        registeredCount: _count.registrations,
        eligibleParticipantsCount: _count.eligibleParticipants,
      })),
      total,
      page,
      pageSize,
    };
  }

  async getLiveSessionDetail(id: string) {
    const session = await this.prisma.liveSession.findUnique({
      where: { id },
      include: {
        course: { select: { id: true, title: true } },
        eligibleParticipants: {
          include: {
            user: { select: { id: true, phone: true, profile: { select: { name: true } } } },
          },
        },
        registrations: {
          orderBy: { registeredAt: 'desc' },
          take: 100,
          include: {
            user: { select: { id: true, phone: true, profile: { select: { name: true } } } },
          },
        },
        _count: {
          select: { registrations: { where: { status: 'REGISTERED' } } },
        },
      },
    });
    if (!session) throw new NotFoundException('Live session not found');

    const { _count, eligibleParticipants, registrations, ...safe } = session;
    return {
      ...this.sanitizeSessionForAdmin(safe),
      registeredCount: _count.registrations,
      eligibleParticipants: eligibleParticipants.map((p) => ({
        userId: p.userId,
        name: p.user.profile?.name ?? 'User',
        phoneMasked: maskPhone(p.user.phone),
        grantedAt: p.createdAt,
      })),
      registrations: registrations.map((r) => ({
        id: r.id,
        userId: r.userId,
        name: r.user.profile?.name ?? 'User',
        phoneMasked: maskPhone(r.user.phone),
        status: r.status,
        reminderEnabled: r.reminderEnabled,
        registeredAt: r.registeredAt,
        cancelledAt: r.cancelledAt,
      })),
    };
  }

  async createLiveSession(actor: User, dto: AdminCreateLiveSessionDto, requestId: string) {
    if (dto.accessType === 'PAID' && !(dto.priceMinor && dto.priceMinor > 0)) {
      throw new BadRequestException('Paid sessions require a positive priceMinor');
    }
    if (dto.accessType !== 'PAID' && (dto.priceMinor ?? 0) !== 0) {
      throw new BadRequestException('Only paid sessions may have a non-zero priceMinor');
    }
    const startAt = new Date(dto.startAt);
    if (isNaN(startAt.getTime())) throw new BadRequestException('Invalid startAt timestamp');
    const timezone = this.validateTimezone(dto.timezone);
    const slug = this.buildSlug(dto.title, dto.slug);

    const existing = await this.prisma.liveSession.findUnique({ where: { slug } });
    if (existing) throw new ConflictException('Live session slug already exists');

    if (dto.accessType === 'ENROLLMENT_RESTRICTED' && !dto.courseId) {
      throw new BadRequestException('courseId is required for ENROLLMENT_RESTRICTED sessions');
    }

    if (dto.courseId) {
      const course = await this.prisma.course.findUnique({ where: { id: dto.courseId } });
      if (!course) throw new NotFoundException('Linked course not found');
    }

    const participantIds = dto.eligibleUserIds
      ? await this.verifyParticipantUsersExist(dto.eligibleUserIds)
      : [];

    const wantsZoomMeeting =
      dto.createZoomMeeting === true ||
      (dto.mediaProvider === 'zoom' && dto.createZoomMeeting !== false);

    const provisioned: { meeting: Awaited<ReturnType<ZoomService['createMeeting']>> | null } = { meeting: null };
    try {
      const created = await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${slug}))::text`;
        if (await tx.liveSession.findUnique({ where: { slug } })) {
          throw new ConflictException('Live session slug already exists; refresh the list before retrying');
        }
        if (wantsZoomMeeting) {
          provisioned.meeting = await this.zoom.createMeeting({
            topic: dto.title.trim(),
            startAt,
            durationMinutes: dto.durationMinutes,
            timezone,
            agenda: dto.description.trim(),
          });
        }

        const zoomMeeting = provisioned.meeting;
        const endAt = new Date(startAt.getTime() + dto.durationMinutes * 60_000);
        const now = new Date();

        const session = await tx.liveSession.create({
          data: {
            title: dto.title.trim(),
            slug,
            description: dto.description.trim(),
            thumbnailReference: dto.thumbnailReference?.trim() || null,
            instructorName: dto.instructorName?.trim() || 'Dr. Venktesh',
            coachSubtitle: dto.coachSubtitle?.trim() || null,
            joiningNote: dto.joiningNote?.trim() || null,
            startAt,
            endAt,
            timezone,
            durationMinutes: dto.durationMinutes,
            capacity: dto.capacity,
            accessType: dto.accessType,
            courseId: dto.courseId ?? null,
            priceMinor: dto.priceMinor ?? 0,
            publicationStatus: dto.publicationStatus ?? 'DRAFT',
            mediaProvider: wantsZoomMeeting ? 'zoom' : (dto.mediaProvider ?? null),
            ...(zoomMeeting
              ? {
                  zoomMeetingId: zoomMeeting.id,
                  zoomMeetingUuid: zoomMeeting.uuid ?? null,
                  zoomHostUserId: zoomMeeting.hostId ?? null,
                  zoomJoinUrl: zoomMeeting.joinUrl,
                  zoomStartUrl: zoomMeeting.startUrl ?? null,
                  zoomPasscode: zoomMeeting.password ?? null,
                  zoomMeetingStatus: 'CREATED',
                  zoomLastSyncedAt: now,
                }
              : {}),
          },
        });

        if (participantIds.length > 0) {
          await tx.liveSessionParticipant.createMany({
            data: participantIds.map((userId) => ({
              sessionId: session.id,
              userId,
              grantedByUserId: actor.id,
            })),
            skipDuplicates: true,
          });
        }

        if (session.publicationStatus === 'PUBLISHED') {
          await this.notifications.prepareLiveSessionAnnouncement(
            {
              id: session.id,
              title: session.title,
              startAt: session.startAt,
              timezone: session.timezone,
              accessType: session.accessType,
            },
            tx,
          );
        }

        await this.audit.record(
          {
            actorUserId: actor.id,
            actorRole: actor.role,
            actionType: 'LIVE_SESSION_CREATE',
            targetResource: 'live_session',
            targetId: session.id,
            updatedValues: {
              title: session.title,
              startAt: session.startAt,
              timezone: session.timezone,
              publicationStatus: session.publicationStatus,
              accessType: session.accessType,
              zoomMeetingId: session.zoomMeetingId,
              eligibleParticipantsCount: participantIds.length,
            },
            result: 'SUCCESS',
            requestId,
          },
          tx,
        );

        return session;
      }, { timeout: 60000 });

      return this.sanitizeSessionForAdmin(created);
    } catch (error) {
      if (provisioned.meeting) {
        try {
          await this.zoom.cancelMeeting(provisioned.meeting.id);
        } catch {
          this.logger.error({ event: 'zoom_creation_cleanup_failed', meetingId: provisioned.meeting.id, requestId });
          throw new ServiceUnavailableException('Zoom meeting cleanup failed. Ask an administrator to reconcile the host meeting list before retrying.');
        }
      }
      throw error;
    }
  }

  async updateLiveSession(
    actor: User,
    id: string,
    dto: AdminUpdateLiveSessionDto,
    requestId: string,
  ) {
    const existing = await this.prisma.liveSession.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Live session not found');

    if (existing.sessionStatus === 'CANCELLED' && dto.sessionStatus !== 'SCHEDULED') {
      throw new BadRequestException('Cancelled live sessions cannot be edited');
    }

    const startAt = dto.startAt ? new Date(dto.startAt) : existing.startAt;
    if (isNaN(startAt.getTime())) throw new BadRequestException('Invalid startAt timestamp');
    const timezone = dto.timezone ? this.validateTimezone(dto.timezone) : existing.timezone;
    const durationMinutes = dto.durationMinutes ?? existing.durationMinutes;
    const endAt = new Date(startAt.getTime() + durationMinutes * 60_000);

    const nextAccessType = dto.accessType ?? existing.accessType;
    const nextCourseId = dto.courseId !== undefined ? dto.courseId : existing.courseId;
    if (nextAccessType === 'ENROLLMENT_RESTRICTED' && !nextCourseId) {
      throw new BadRequestException('courseId is required for ENROLLMENT_RESTRICTED sessions');
    }
    if (dto.courseId) {
      const course = await this.prisma.course.findUnique({ where: { id: dto.courseId } });
      if (!course) throw new NotFoundException('Linked course not found');
    }

    const participantIds = dto.eligibleUserIds !== undefined
      ? await this.verifyParticipantUsersExist(dto.eligibleUserIds)
      : undefined;

    const scheduleOrMetaChanged =
      dto.title !== undefined ||
      dto.description !== undefined ||
      dto.startAt !== undefined ||
      dto.durationMinutes !== undefined ||
      dto.timezone !== undefined;

    let syncedZoom: Awaited<ReturnType<ZoomService['updateMeeting']>> | null = null;
    if (existing.zoomMeetingId && scheduleOrMetaChanged && this.zoom.isEnabled()) {
      try {
        syncedZoom = await this.zoom.updateMeeting(existing.zoomMeetingId, {
          ...(dto.title !== undefined ? { topic: dto.title.trim() } : {}),
          ...(dto.description !== undefined ? { agenda: dto.description.trim() } : {}),
          ...(dto.startAt !== undefined ? { startAt } : {}),
          ...(dto.durationMinutes !== undefined ? { durationMinutes } : {}),
          ...(dto.timezone !== undefined ? { timezone } : {}),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message.slice(0, 300) : 'Failed to update Zoom meeting';
        await this.prisma.liveSession.update({
          where: { id },
          data: { zoomSyncError: msg, zoomLastSyncedAt: new Date() },
        });
        await this.recordZoomIntegrationFailure('ZOOM_MEETING_UPDATE', id, msg, requestId);
        throw new ServiceUnavailableException(msg);
      }
    }

    const now = new Date();
    const startChanged = startAt.getTime() !== existing.startAt.getTime();
    const newlyPublished =
      existing.publicationStatus !== 'PUBLISHED' && dto.publicationStatus === 'PUBLISHED';

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('live_session_register_' || ${id}))`;
      if (startChanged) await tx.seatReservation.updateMany({ where: { sessionId: id, status: 'RESERVED' }, data: { status: 'CANCELLED' } });
      if (dto.capacity !== undefined) {
        const [registeredCount, reservedCount] = await Promise.all([
          tx.liveSessionRegistration.count({ where: { sessionId: id, status: 'REGISTERED' } }),
          tx.seatReservation.count({ where: { sessionId: id, status: 'RESERVED', expiresAt: { gt: now } } }),
        ]);
        if (dto.capacity < registeredCount + reservedCount) {
          throw new ConflictException(
            `Cannot reduce capacity below ${registeredCount + reservedCount} confirmed/reserved seats`,
          );
        }
      }
      const next = await tx.liveSession.update({
        where: { id },
        data: {
          ...(dto.title !== undefined ? { title: dto.title.trim() } : {}),
          ...(dto.description !== undefined ? { description: dto.description.trim() } : {}),
          ...(dto.thumbnailReference !== undefined
            ? { thumbnailReference: dto.thumbnailReference?.trim() || null }
            : {}),
          ...(dto.instructorName !== undefined ? { instructorName: dto.instructorName.trim() } : {}),
          ...(dto.coachSubtitle !== undefined ? { coachSubtitle: dto.coachSubtitle?.trim() || null } : {}),
          ...(dto.joiningNote !== undefined ? { joiningNote: dto.joiningNote?.trim() || null } : {}),
          startAt,
          endAt,
          timezone,
          durationMinutes,
          ...(dto.capacity !== undefined ? { capacity: dto.capacity } : {}),
          ...(dto.accessType !== undefined ? { accessType: dto.accessType } : {}),
          ...(dto.courseId !== undefined ? { courseId: dto.courseId } : {}),
          ...(dto.sessionStatus !== undefined ? { sessionStatus: dto.sessionStatus } : {}),
          ...(dto.publicationStatus !== undefined ? { publicationStatus: dto.publicationStatus } : {}),
          ...(dto.priceMinor !== undefined ? { priceMinor: dto.priceMinor } : {}),
          ...(syncedZoom
            ? {
                zoomJoinUrl: syncedZoom.joinUrl,
                ...(syncedZoom.password !== undefined ? { zoomPasscode: syncedZoom.password } : {}),
                ...(syncedZoom.startUrl ? { zoomStartUrl: syncedZoom.startUrl } : {}),
                zoomSyncError: null,
                zoomLastSyncedAt: now,
              }
            : {}),
        },
      });

      if (participantIds !== undefined) {
        await tx.liveSessionParticipant.deleteMany({ where: { sessionId: id } });
        if (participantIds.length > 0) {
          await tx.liveSessionParticipant.createMany({
            data: participantIds.map((userId) => ({
              sessionId: id,
              userId,
              grantedByUserId: actor.id,
            })),
            skipDuplicates: true,
          });
        }
      }

      if (startChanged) {
        const reminderInstant = new Date(startAt.getTime() - 60 * 60 * 1000);
        if (reminderInstant > now) {
          await tx.reminderPreference.updateMany({
            where: { entityType: 'LIVE_SESSION', entityId: id, status: 'PENDING' },
            data: { scheduledFor: reminderInstant },
          });
        }
        await this.notifications.prepareLiveSessionRescheduled(
          {
            id,
            title: next.title,
            previousStartAt: existing.startAt,
            newStartAt: startAt,
            timezone: next.timezone,
          },
          tx,
        );
      }

      if (newlyPublished) {
        await this.notifications.prepareLiveSessionAnnouncement(
          {
            id,
            title: next.title,
            startAt: next.startAt,
            timezone: next.timezone,
            accessType: next.accessType,
          },
          tx,
        );
      }

      await this.audit.record(
        {
          actorUserId: actor.id,
          actorRole: actor.role,
          actionType: startChanged ? 'LIVE_SESSION_RESCHEDULE' : 'LIVE_SESSION_UPDATE',
          targetResource: 'live_session',
          targetId: id,
          previousValues: {
            startAt: existing.startAt,
            durationMinutes: existing.durationMinutes,
            sessionStatus: existing.sessionStatus,
            publicationStatus: existing.publicationStatus,
          },
          updatedValues: {
            startAt: next.startAt,
            durationMinutes: next.durationMinutes,
            sessionStatus: next.sessionStatus,
            publicationStatus: next.publicationStatus,
          },
          result: 'SUCCESS',
          requestId,
        },
        tx,
      );

      return next;
    });

    return this.sanitizeSessionForAdmin(updated);
  }

  async cancelLiveSession(
    actor: User,
    id: string,
    dto: AdminCancelLiveSessionDto,
    requestId: string,
  ) {
    const existing = await this.prisma.liveSession.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Live session not found');

    if (existing.sessionStatus === 'CANCELLED') {
      return this.sanitizeSessionForAdmin(existing);
    }

    if (existing.sessionStatus === 'COMPLETED') {
      throw new BadRequestException('Completed sessions cannot be cancelled');
    }

    if (existing.zoomMeetingId && this.zoom.isEnabled()) {
      try {
        await this.zoom.cancelMeeting(existing.zoomMeetingId);
      } catch (err) {
        const msg = err instanceof Error ? err.message.slice(0, 300) : 'Failed to cancel Zoom meeting';
        await this.prisma.liveSession.update({
          where: { id },
          data: { zoomSyncError: msg, zoomLastSyncedAt: new Date() },
        });
        await this.recordZoomIntegrationFailure('ZOOM_MEETING_CANCEL', id, msg, requestId);
        throw new ServiceUnavailableException(msg);
      }
    }

    const now = new Date();
    const reason = dto.reason?.trim() || 'Cancelled by administrator';

    const cancelled = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('live_session_register_' || ${id}))`;
      await tx.seatReservation.updateMany({ where: { sessionId: id, status: 'RESERVED' }, data: { status: 'CANCELLED' } });
      const payments = await tx.paymentTransaction.findMany({ where: { status: 'CAPTURED', order: { liveSessionId: id } } });
      for (const payment of payments) await tx.paymentRefund.upsert({ where: { transactionId_idempotencyKey: { transactionId: payment.id, idempotencyKey: 'class-cancelled' } }, create: { transactionId: payment.id, idempotencyKey: 'class-cancelled', amountMinor: payment.amountMinor, reason, status: 'REQUESTED' }, update: {} });
      const next = await tx.liveSession.update({
        where: { id },
        data: {
          sessionStatus: 'CANCELLED',
          cancelledAt: now,
          cancellationReason: reason,
          ...(existing.zoomMeetingId
            ? { zoomMeetingStatus: 'CANCELLED', zoomSyncError: null, zoomLastSyncedAt: now }
            : {}),
        },
      });

      await tx.reminderPreference.updateMany({
        where: { entityType: 'LIVE_SESSION', entityId: id, status: 'PENDING' },
        data: { status: 'CANCELLED' },
      });

      await this.notifications.prepareLiveSessionCancelled(
        { id, title: existing.title, reason },
        tx,
      );

      await this.audit.record(
        {
          actorUserId: actor.id,
          actorRole: actor.role,
          actionType: 'LIVE_SESSION_CANCEL',
          targetResource: 'live_session',
          targetId: id,
          previousValues: { sessionStatus: existing.sessionStatus },
          updatedValues: { sessionStatus: 'CANCELLED', reason },
          result: 'SUCCESS',
          requestId,
        },
        tx,
      );

      return next;
    });

    return this.sanitizeSessionForAdmin(cancelled);
  }

  async createZoomMeetingForSession(actor: User, id: string, requestId: string) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('zoom_meeting_create_' || ${id}))`;
      const existing = await tx.liveSession.findUnique({ where: { id } });
      if (!existing) throw new NotFoundException('Live session not found');
      if (existing.sessionStatus === 'CANCELLED' || existing.sessionStatus === 'COMPLETED') {
        throw new BadRequestException('Cannot create a Zoom meeting for a cancelled or completed session');
      }
      if (existing.zoomMeetingId) {
        throw new ConflictException('A Zoom meeting is already linked to this live session');
      }

      let meeting: Awaited<ReturnType<ZoomService['createMeeting']>>;
      try {
        meeting = await this.zoom.createMeeting({
          topic: existing.title,
          startAt: existing.startAt,
          durationMinutes: existing.durationMinutes,
          timezone: existing.timezone,
          agenda: existing.description,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message.slice(0, 300) : 'Failed to create Zoom meeting';
        await tx.liveSession.update({
          where: { id },
          data: { zoomSyncError: msg, zoomLastSyncedAt: new Date() },
        });
        await this.recordZoomIntegrationFailure('ZOOM_MEETING_CREATE', id, msg, requestId);
        throw err;
      }

      const updated = await tx.liveSession.update({
        where: { id },
        data: {
          mediaProvider: 'zoom',
          zoomMeetingId: meeting.id,
          zoomMeetingUuid: meeting.uuid ?? null,
          zoomHostUserId: meeting.hostId ?? null,
          zoomJoinUrl: meeting.joinUrl,
          zoomStartUrl: meeting.startUrl ?? null,
          zoomPasscode: meeting.password ?? null,
          zoomMeetingStatus: 'CREATED',
          zoomSyncError: null,
          zoomLastSyncedAt: new Date(),
        },
      });

      await this.audit.record(
        {
          actorUserId: actor.id,
          actorRole: actor.role,
          actionType: 'LIVE_SESSION_ZOOM_CREATE',
          targetResource: 'live_session',
          targetId: id,
          updatedValues: { zoomMeetingId: meeting.id, zoomMeetingStatus: 'CREATED' },
          result: 'SUCCESS',
          requestId,
        },
        tx,
      );

      return this.sanitizeSessionForAdmin(updated);
    });
  }

  async syncZoomMeetingForSession(actor: User, id: string, requestId: string) {
    const existing = await this.prisma.liveSession.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Live session not found');
    if (!existing.zoomMeetingId) {
      throw new BadRequestException('Live session does not have a linked Zoom meeting');
    }

    let remote: Awaited<ReturnType<ZoomService['getMeeting']>>;
    try {
      remote = await this.zoom.getMeeting(existing.zoomMeetingId);
    } catch (err) {
      const msg = err instanceof Error ? err.message.slice(0, 300) : 'Zoom sync failed';
      await this.prisma.liveSession.update({
        where: { id },
        data: { zoomSyncError: msg, zoomLastSyncedAt: new Date() },
      });
      await this.recordZoomIntegrationFailure('ZOOM_MEETING_SYNC', id, msg, requestId);
      throw err;
    }

    const mappedStatus =
      remote.status === 'started'
        ? 'LIVE'
        : remote.status === 'finished'
          ? 'COMPLETED'
          : existing.sessionStatus;

    const updated = await this.prisma.liveSession.update({
      where: { id },
      data: {
        zoomMeetingUuid: remote.uuid ?? existing.zoomMeetingUuid,
        zoomJoinUrl: remote.joinUrl,
        ...(remote.password !== undefined ? { zoomPasscode: remote.password } : {}),
        ...(remote.startUrl ? { zoomStartUrl: remote.startUrl } : {}),
        zoomMeetingStatus: remote.status ? remote.status.toUpperCase() : existing.zoomMeetingStatus,
        sessionStatus: existing.sessionStatus === 'CANCELLED' ? 'CANCELLED' : mappedStatus,
        zoomSyncError: null,
        zoomLastSyncedAt: new Date(),
      },
    });

    await this.audit.record({
      actorUserId: actor.id,
      actorRole: actor.role,
      actionType: 'LIVE_SESSION_ZOOM_SYNC',
      targetResource: 'live_session',
      targetId: id,
      updatedValues: {
        zoomMeetingId: updated.zoomMeetingId,
        zoomMeetingStatus: updated.zoomMeetingStatus,
        sessionStatus: updated.sessionStatus,
      },
      result: 'SUCCESS',
      requestId,
    });

    return this.sanitizeSessionForAdmin(updated);
  }

  async startLiveSessionAsHost(actor: User, id: string, requestId: string) {
    const existing = await this.prisma.liveSession.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Live session not found');
    if (existing.sessionStatus === 'CANCELLED' || existing.sessionStatus === 'COMPLETED') {
      throw new BadRequestException('Cannot start a cancelled or completed session');
    }
    if (!existing.zoomMeetingId) {
      throw new BadRequestException('No Zoom meeting is linked to this session yet');
    }

    // Refresh meeting from Zoom API so the host receives a fresh, unexpired start_url (zak token).
    const remote = await this.zoom.getMeeting(existing.zoomMeetingId);
    const startUrl = remote.startUrl ?? existing.zoomStartUrl;
    if (!startUrl) {
      throw new ServiceUnavailableException('Zoom did not provide a host start URL for this meeting');
    }

    const updated = await this.prisma.liveSession.update({
      where: { id },
      data: {
        zoomJoinUrl: remote.joinUrl,
        zoomStartUrl: startUrl,
        ...(remote.password !== undefined ? { zoomPasscode: remote.password } : {}),
        zoomMeetingStatus: 'STARTED',
        sessionStatus: existing.sessionStatus === 'SCHEDULED' ? 'LIVE' : existing.sessionStatus,
        zoomSyncError: null,
        zoomLastSyncedAt: new Date(),
      },
    });

    await this.audit.record({
      actorUserId: actor.id,
      actorRole: actor.role,
      actionType: 'LIVE_SESSION_HOST_START',
      targetResource: 'live_session',
      targetId: id,
      updatedValues: {
        zoomMeetingId: updated.zoomMeetingId,
        sessionStatus: updated.sessionStatus,
      },
      result: 'SUCCESS',
      requestId,
    });

    return {
      sessionId: updated.id,
      zoomMeetingId: updated.zoomMeetingId,
      sessionStatus: updated.sessionStatus,
      startUrl,
    };
  }

  async configureLiveSessionParticipants(
    actor: User,
    id: string,
    dto: AdminConfigureParticipantsDto,
    requestId: string,
  ) {
    const existing = await this.prisma.liveSession.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Live session not found');

    const nextAccessType = dto.accessType ?? existing.accessType;
    const nextCourseId = dto.courseId !== undefined ? dto.courseId : existing.courseId;
    if (nextAccessType === 'ENROLLMENT_RESTRICTED' && !nextCourseId) {
      throw new BadRequestException('courseId is required for ENROLLMENT_RESTRICTED sessions');
    }
    if (dto.courseId) {
      const course = await this.prisma.course.findUnique({ where: { id: dto.courseId } });
      if (!course) throw new NotFoundException('Linked course not found');
    }

    const participantIds = await this.verifyParticipantUsersExist(dto.userIds);

    await this.prisma.$transaction(async (tx) => {
      await tx.liveSession.update({
        where: { id },
        data: {
          accessType: nextAccessType,
          courseId: nextCourseId,
        },
      });
      await tx.liveSessionParticipant.deleteMany({ where: { sessionId: id } });
      if (participantIds.length > 0) {
        await tx.liveSessionParticipant.createMany({
          data: participantIds.map((userId) => ({
            sessionId: id,
            userId,
            grantedByUserId: actor.id,
          })),
          skipDuplicates: true,
        });
      }

      await this.audit.record(
        {
          actorUserId: actor.id,
          actorRole: actor.role,
          actionType: 'LIVE_SESSION_PARTICIPANTS_UPDATE',
          targetResource: 'live_session',
          targetId: id,
          updatedValues: {
            accessType: nextAccessType,
            courseId: nextCourseId,
            participantCount: participantIds.length,
          },
          result: 'SUCCESS',
          requestId,
        },
        tx,
      );
    });

    return this.getLiveSessionDetail(id);
  }

  async listZoomMeetings(query: AdminZoomMeetingsQueryDto) {
    const result = await this.zoom.listMeetings({
      type: query.type,
      pageSize: query.pageSize,
      nextPageToken: query.nextPageToken,
    });
    return {
      items: result.meetings.map((m) => {
        const copy = { ...m } as Record<string, unknown>;
        delete copy['startUrl'];
        delete copy['password'];
        return copy;
      }),
      nextPageToken: result.nextPageToken,
    };
  }

  async createZoomMeetingForBooking(actor: User, bookingId: string, requestId: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: { service: true },
    });
    if (!booking) throw new NotFoundException('Booking not found');
    if (booking.status !== 'CONFIRMED') {
      throw new BadRequestException('Zoom meetings can only be created for confirmed bookings');
    }
    if (booking.zoomMeetingId) {
      throw new ConflictException('A Zoom meeting is already linked to this booking');
    }

    const durationMinutes = Math.max(
      5,
      Math.round((booking.endAt.getTime() - booking.startAt.getTime()) / 60_000),
    );
    const meeting = await this.zoom.createMeeting({
      topic: `Consultation: ${booking.service.title}`,
      startAt: booking.startAt,
      durationMinutes,
      timezone: 'Asia/Kolkata',
    });

    const updated = await this.prisma.booking.update({
      where: { id: bookingId },
      data: {
        zoomMeetingId: meeting.id,
        zoomMeetingUuid: meeting.uuid ?? null,
        zoomJoinUrl: meeting.joinUrl,
        zoomStartUrl: meeting.startUrl ?? null,
        zoomPasscode: meeting.password ?? null,
        zoomMeetingStatus: 'CREATED',
        zoomSyncError: null,
        zoomLastSyncedAt: new Date(),
      },
    });

    await this.audit.record({
      actorUserId: actor.id,
      actorRole: actor.role,
      actionType: 'BOOKING_ZOOM_CREATE',
      targetResource: 'booking',
      targetId: bookingId,
      updatedValues: { zoomMeetingId: meeting.id },
      result: 'SUCCESS',
      requestId,
    });

    return this.sanitizeBookingForAdmin(updated);
  }

  async startBookingMeetingAsHost(actor: User, bookingId: string, requestId: string) {
    const booking = await this.prisma.booking.findUnique({ where: { id: bookingId } });
    if (!booking) throw new NotFoundException('Booking not found');
    if (booking.status !== 'CONFIRMED') {
      throw new BadRequestException('Only confirmed bookings can be started');
    }
    if (!booking.zoomMeetingId) {
      throw new BadRequestException('No Zoom meeting is linked to this booking');
    }
    const remote = await this.zoom.getMeeting(booking.zoomMeetingId);
    const startUrl = remote.startUrl ?? booking.zoomStartUrl;
    if (!startUrl) {
      throw new ServiceUnavailableException('Zoom did not return a host start URL');
    }

    await this.prisma.booking.update({
      where: { id: bookingId },
      data: {
        zoomJoinUrl: remote.joinUrl,
        zoomStartUrl: startUrl,
        ...(remote.password !== undefined ? { zoomPasscode: remote.password } : {}),
        zoomMeetingStatus: 'STARTED',
        zoomSyncError: null,
        zoomLastSyncedAt: new Date(),
      },
    });

    await this.audit.record({
      actorUserId: actor.id,
      actorRole: actor.role,
      actionType: 'BOOKING_HOST_START',
      targetResource: 'booking',
      targetId: bookingId,
      updatedValues: { zoomMeetingId: booking.zoomMeetingId },
      result: 'SUCCESS',
      requestId,
    });

    return {
      bookingId,
      zoomMeetingId: booking.zoomMeetingId,
      startUrl,
    };
  }

  async listEnrollments(query: AdminPageQueryDto) {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 20;
    const [items, total] = await Promise.all([
      this.prisma.enrollment.findMany({
        orderBy: [{ enrolledAt: 'desc' }, { id: 'asc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: {
          course: { select: { id: true, title: true, priceMinor: true } },
          user: { select: { id: true, phone: true, profile: { select: { name: true } } } },
        },
      }),
      this.prisma.enrollment.count(),
    ]);

    return {
      items: items.map((e) => ({
        id: e.id,
        enrollmentStatus: e.enrollmentStatus,
        accessSource: e.accessSource,
        enrolledAt: e.enrolledAt,
        course: e.course,
        student: {
          id: e.user.id,
          name: e.user.profile?.name ?? 'Guest',
          phoneMasked: maskPhone(e.user.phone),
        },
      })),
      total,
      page,
      pageSize,
    };
  }

  async listPayments(query: AdminPaymentsQueryDto) {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 20;
    const where: Prisma.PaymentOrderWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.purpose ? { purpose: query.purpose } : {}),
      ...(query.search
        ? {
            OR: [
              { titleSnapshot: { contains: query.search, mode: 'insensitive' } },
              { providerOrderId: { contains: query.search, mode: 'insensitive' } },
              { receipt: { number: { contains: query.search, mode: 'insensitive' } } },
              { transactions: { some: { providerPaymentId: { contains: query.search, mode: 'insensitive' } } } },
              { user: { phone: { contains: query.search, mode: 'insensitive' } } },
              { user: { profile: { is: { name: { contains: query.search, mode: 'insensitive' } } } } },
              { course: { title: { contains: query.search, mode: 'insensitive' } } },
              { liveSession: { title: { contains: query.search, mode: 'insensitive' } } },
            ],
          }
        : {}),
    };

    const [
      orders,
      total,
      failedDiagnostics,
      totalAll,
      capturedAgg,
      pendingCount,
      failedCount,
      reconCount,
      refundedOrdersCount,
      refundedAgg,
    ] = await Promise.all([
      this.prisma.paymentOrder.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: {
          user: { select: { id: true, phone: true, profile: { select: { name: true } } } },
          booking: {
            select: {
              id: true,
              status: true,
              paymentStatus: true,
              startAt: true,
              expiresAt: true,
              service: { select: { title: true } },
            },
          },
          course: { select: { id: true, title: true } },
          liveSession: { select: { id: true, title: true } },
          reservation: { select: { status: true, expiresAt: true } },
          receipt: { select: { id: true, number: true, issuedAt: true } },
          transactions: {
            orderBy: { createdAt: 'desc' },
            select: {
              id: true,
              provider: true,
              providerPaymentId: true,
              amountMinor: true,
              currency: true,
              status: true,
              verifiedAt: true,
              createdAt: true,
              refunds: {
                orderBy: { createdAt: 'desc' },
                select: {
                  id: true,
                  amountMinor: true,
                  reason: true,
                  status: true,
                  providerRefundId: true,
                  createdAt: true,
                },
              },
            },
          },
        },
      }),
      this.prisma.paymentOrder.count({ where }),
      this.prisma.paymentOrder.findMany({
        where: { status: { in: ['FAILED', 'RECONCILIATION_REQUIRED'] } },
        orderBy: { updatedAt: 'desc' },
        take: 25,
        select: {
          id: true,
          purpose: true,
          provider: true,
          amountMinor: true,
          currency: true,
          status: true,
          bookingId: true,
          courseId: true,
          liveSessionId: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
      this.prisma.paymentOrder.count(),
      this.prisma.paymentOrder.groupBy({
        by: ['currency'],
        where: {
          status: 'CAPTURED',
          verifiedAt: { not: null },
          fulfilledAt: { not: null },
          transactions: { none: { refunds: { some: { status: 'PROCESSED' } } } },
        },
        _count: { _all: true },
        _sum: { amountMinor: true },
      }),
      this.prisma.paymentOrder.count({ where: { status: 'PENDING', cancelledAt: null } }),
      this.prisma.paymentOrder.count({ where: { status: 'FAILED' } }),
      this.prisma.paymentOrder.count({ where: { status: 'RECONCILIATION_REQUIRED' } }),
      this.prisma.paymentOrder.count({
        where: { transactions: { some: { refunds: { some: { status: 'PROCESSED' } } } } },
      }),
      this.prisma.paymentRefund.aggregate({
        where: { status: 'PROCESSED' },
        _sum: { amountMinor: true },
      }),
    ]);

    const razorpay = inspectRazorpayConfiguration(this.config);
    const distribution = inspectDistributionConfiguration(this.config);
    const capturedCount = capturedAgg.reduce((sum, entry) => sum + entry._count._all, 0);
    const inrCapturedMinor =
      capturedAgg.find((entry) => entry.currency === 'INR')?._sum.amountMinor ?? 0;
    const now = new Date();

    return {
      livePaymentsEnabled: razorpay.liveExecutionAllowed,
      gateway: {
        mode: razorpay.mode,
        provider: razorpay.provider,
        status: razorpay.status,
        summary: razorpay.summary,
        keyIdPrefix: razorpay.keyIdPrefix,
        webhookConfigured: razorpay.webhookSecretConfigured,
        distributionChannel: distribution.channel,
        directApkDigitalCheckoutEnabled: distribution.razorpayDigitalCheckoutAllowed,
        storeBillingEnabled: distribution.storeBillingEnabled,
      },
      summary: {
        totalOrders: totalAll,
        capturedCount,
        pendingCount,
        failedCount,
        reconciliationRequiredCount: reconCount,
        refundedCount: refundedOrdersCount,
        refundedVolumeMinor: refundedAgg._sum.amountMinor ?? 0,
        capturedVolumeMinor: inrCapturedMinor,
        currency: 'INR',
        volumeByCurrency: capturedAgg.map((entry) => ({
          currency: entry.currency,
          count: entry._count._all,
          amountMinor: entry._sum.amountMinor ?? 0,
        })),
      },
      items: orders.map((o) => ({
        id: o.id,
        purpose: o.purpose,
        provider: o.provider,
        providerOrderId: o.providerOrderId,
        amountMinor: o.amountMinor,
        currency: o.currency,
        status: o.status,
        paymentStatus: computeOrderPaymentStatus(o, now),
        titleSnapshot:
          o.titleSnapshot ??
          o.course?.title ??
          o.liveSession?.title ??
          o.booking?.service?.title ??
          null,
        cancelledAt: o.cancelledAt,
        expiresAt: o.expiresAt ?? o.reservation?.expiresAt ?? o.booking?.expiresAt ?? null,
        verifiedAt: o.verifiedAt,
        fulfilledAt: o.fulfilledAt,
        createdAt: o.createdAt,
        receipt: o.receipt,
        reservation: o.reservation,
        user: {
          id: o.user.id,
          name: o.user.profile?.name ?? 'Guest',
          phoneMasked: maskPhone(o.user.phone),
        },
        booking: o.booking,
        course: o.course,
        liveSession: o.liveSession,
        transactions: o.transactions,
      })),
      failedDiagnostics,
      total,
      page,
      pageSize,
    };
  }

  async getNotificationsOverview() {
    const firebaseHealth = this.firebaseAdmin.getHealthDiagnostics();
    const deliverySupported = this.firebaseAdmin.isConfiguredAndEnabled();
    const firebase = this.integrations.getIntegrationsHealth().find((i) => i.key === 'firebase') ?? {
      key: 'firebase' as const,
      name: 'Firebase Notifications',
      status: firebaseHealth.status,
      configured: deliverySupported,
      summary: firebaseHealth.summary,
    };

    const [
      hookEvents,
      scheduledReminders,
      totalActiveUsers,
      optInUsers,
      publishedCourses,
      upcomingLiveSessions,
      activeAndroidDevices,
      activeIosDevices,
      campaignCounts,
      recentCampaigns,
    ] = await Promise.all([
      this.prisma.notificationHookEvent.findMany({
        orderBy: { createdAt: 'desc' },
        take: 50,
      }),
      this.prisma.reminderPreference.findMany({
        orderBy: { scheduledFor: 'desc' },
        take: 50,
        include: {
          user: {
            select: {
              id: true,
              phone: true,
              profile: { select: { name: true } },
            },
          },
        },
      }),
      this.prisma.user.count({ where: { status: 'ACTIVE' } }),
      this.prisma.userProfile.count({ where: { notificationsEnabled: true } }),
      this.prisma.course.count({ where: { publicationStatus: 'PUBLISHED' } }),
      this.prisma.liveSession.count({
        where: {
          startAt: { gte: new Date() },
          publicationStatus: 'PUBLISHED',
          sessionStatus: { in: ['SCHEDULED', 'LIVE'] },
        },
      }),
      this.prisma.notificationDevice.count({
        where: { isActive: true, notificationsEnabled: true, platform: 'ANDROID' },
      }),
      this.prisma.notificationDevice.count({
        where: { isActive: true, notificationsEnabled: true, platform: 'IOS' },
      }),
      this.prisma.notificationCampaign.groupBy({
        by: ['status'],
        _count: { _all: true },
      }),
      this.prisma.notificationCampaign.findMany({
        orderBy: { createdAt: 'desc' },
        take: 15,
        select: {
          id: true,
          category: true,
          audienceType: true,
          title: true,
          status: true,
          scheduledFor: true,
          targetUserCount: true,
          targetDeviceCount: true,
          acceptedCount: true,
          failedCount: true,
          skippedCount: true,
          createdAt: true,
        },
      }),
    ]);

    const campaignsByStatus: Record<string, number> = {};
    for (const row of campaignCounts) {
      campaignsByStatus[row.status] = row._count._all;
    }

    return {
      firebase: {
        ...firebase,
        diagnostics: firebaseHealth,
      },
      deliverySupported,
      deliveryBlockerReason: deliverySupported ? null : firebaseHealth.summary,
      audienceStats: {
        totalActiveUsers,
        optInUsers,
        publishedCourses,
        upcomingLiveSessions,
        registeredDevices: activeAndroidDevices + activeIosDevices,
        activeAndroidDevices,
        activeIosDevices,
      },
      campaignStats: {
        scheduled: campaignsByStatus['SCHEDULED'] ?? 0,
        queued: campaignsByStatus['QUEUED'] ?? 0,
        dispatching: campaignsByStatus['DISPATCHING'] ?? 0,
        completed: campaignsByStatus['COMPLETED'] ?? 0,
        partiallyFailed: campaignsByStatus['PARTIALLY_FAILED'] ?? 0,
        failed: campaignsByStatus['FAILED'] ?? 0,
        cancelled: campaignsByStatus['CANCELLED'] ?? 0,
      },
      recentCampaigns,
      hookEvents: hookEvents.map((h) => ({
        id: h.id,
        hookType: h.hookType,
        entityType: h.entityType,
        entityId: h.entityId,
        targetAudience: h.targetAudience,
        title: h.title,
        payload: h.payload ?? {},
        scheduledFor: h.scheduledFor,
        status: h.status,
        campaignId: h.campaignId,
        createdAt: h.createdAt,
      })),
      scheduledReminders: scheduledReminders.map((r) => ({
        id: r.id,
        entityType: r.entityType,
        entityId: r.entityId,
        minutesBefore: r.minutesBefore,
        channel: r.channel,
        isEnabled: r.isEnabled,
        scheduledFor: r.scheduledFor,
        status: r.status,
        recipient: {
          id: r.user?.id ?? '',
          name: r.user?.profile?.name ?? 'Guest',
          phoneMasked: r.user?.phone ? maskPhone(r.user.phone) : '••••',
        },
      })),
    };
  }
}
