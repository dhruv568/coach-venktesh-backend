import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Prisma, User } from '../generated/prisma/client.js';
import { PrismaService } from '../database/prisma.service.js';
import { maskPhone } from '../auth/permissions.js';
import { AuditService } from './audit.service.js';
import type {
  AdminBookingsQueryDto,
  AdminCreateConsultationDto,
  AdminCreateLiveSessionDto,
  AdminPageQueryDto,
  AdminPaymentsQueryDto,
  AdminUpdateBookingStatusDto,
  AdminUpdateConsultationDto,
  AdminUpdateLiveSessionDto,
} from './admin.dto.js';

@Injectable()
export class AdminOperationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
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
    const where: Prisma.BookingWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.consultationServiceId ? { consultationServiceId: query.consultationServiceId } : {}),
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

  async updateBookingStatus(
    actor: User,
    bookingId: string,
    dto: AdminUpdateBookingStatusDto,
    requestId: string,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const booking = await tx.booking.findUnique({ where: { id: bookingId } });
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

  private isZoomConfigured(): boolean {
    const acct = this.config.get<string>('ZOOM_ACCOUNT_ID') ?? process.env['ZOOM_ACCOUNT_ID'];
    const cid = this.config.get<string>('ZOOM_CLIENT_ID') ?? process.env['ZOOM_CLIENT_ID'];
    const csec = this.config.get<string>('ZOOM_CLIENT_SECRET') ?? process.env['ZOOM_CLIENT_SECRET'];
    return Boolean(acct?.trim() && cid?.trim() && csec?.trim());
  }

  async listLiveSessions(query: AdminPageQueryDto) {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 20;
    const [items, total] = await Promise.all([
      this.prisma.liveSession.findMany({
        orderBy: [{ startAt: 'desc' }, { id: 'asc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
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
          publicationStatus: true,
          mediaProvider: true,
          courseId: true,
          priceMinor: true,
          currency: true,
          _count: {
            select: { registrations: { where: { status: 'REGISTERED' } } },
          },
        },
      }),
      this.prisma.liveSession.count(),
    ]);

    return {
      items: items.map((s) => ({
        ...s,
        registeredCount: s._count.registrations,
      })),
      total,
      page,
      pageSize,
    };
  }

  async createLiveSession(actor: User, dto: AdminCreateLiveSessionDto, requestId: string) {
    const startAt = new Date(dto.startAt);
    if (isNaN(startAt.getTime())) throw new BadRequestException('Invalid startAt timestamp');
    const existing = await this.prisma.liveSession.findUnique({ where: { slug: dto.slug } });
    if (existing) throw new ConflictException('Live session slug already exists');

    if (dto.mediaProvider === 'zoom' && !this.isZoomConfigured()) {
      throw new ServiceUnavailableException('Zoom integration credentials are not configured');
    }

    if (dto.courseId) {
      const course = await this.prisma.course.findUnique({ where: { id: dto.courseId } });
      if (!course) throw new NotFoundException('Linked course not found');
    }

    const endAt = new Date(startAt.getTime() + dto.durationMinutes * 60_000);
    const created = await this.prisma.liveSession.create({
      data: {
        title: dto.title.trim(),
        slug: dto.slug.trim(),
        description: dto.description.trim(),
        instructorName: dto.instructorName.trim(),
        startAt,
        endAt,
        durationMinutes: dto.durationMinutes,
        capacity: dto.capacity,
        accessType: dto.accessType,
        courseId: dto.courseId ?? null,
        priceMinor: dto.priceMinor ?? 0,
        publicationStatus: dto.publicationStatus ?? 'DRAFT',
        mediaProvider: dto.mediaProvider ?? null,
      },
    });

    await this.audit.record({
      actorUserId: actor.id,
      actorRole: actor.role,
      actionType: 'LIVE_SESSION_CREATE',
      targetResource: 'live_session',
      targetId: created.id,
      updatedValues: {
        title: created.title,
        startAt: created.startAt,
        publicationStatus: created.publicationStatus,
      },
      result: 'SUCCESS',
      requestId,
    });
    return created;
  }

  async updateLiveSession(
    actor: User,
    id: string,
    dto: AdminUpdateLiveSessionDto,
    requestId: string,
  ) {
    const existing = await this.prisma.liveSession.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Live session not found');

    const startAt = dto.startAt ? new Date(dto.startAt) : existing.startAt;
    if (isNaN(startAt.getTime())) throw new BadRequestException('Invalid startAt timestamp');
    const durationMinutes = dto.durationMinutes ?? existing.durationMinutes;
    const endAt = new Date(startAt.getTime() + durationMinutes * 60_000);

    const updated = await this.prisma.liveSession.update({
      where: { id },
      data: {
        ...(dto.title !== undefined ? { title: dto.title.trim() } : {}),
        ...(dto.description !== undefined ? { description: dto.description.trim() } : {}),
        ...(dto.instructorName !== undefined ? { instructorName: dto.instructorName.trim() } : {}),
        startAt,
        endAt,
        durationMinutes,
        ...(dto.capacity !== undefined ? { capacity: dto.capacity } : {}),
        ...(dto.accessType !== undefined ? { accessType: dto.accessType } : {}),
        ...(dto.sessionStatus !== undefined ? { sessionStatus: dto.sessionStatus } : {}),
        ...(dto.publicationStatus !== undefined ? { publicationStatus: dto.publicationStatus } : {}),
        ...(dto.priceMinor !== undefined ? { priceMinor: dto.priceMinor } : {}),
      },
    });

    await this.audit.record({
      actorUserId: actor.id,
      actorRole: actor.role,
      actionType: 'LIVE_SESSION_UPDATE',
      targetResource: 'live_session',
      targetId: id,
      previousValues: {
        sessionStatus: existing.sessionStatus,
        publicationStatus: existing.publicationStatus,
      },
      updatedValues: {
        sessionStatus: updated.sessionStatus,
        publicationStatus: updated.publicationStatus,
      },
      result: 'SUCCESS',
      requestId,
    });
    return updated;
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
    const where: Prisma.PaymentOrderWhereInput = query.status ? { status: query.status } : {};

    const [orders, total, failedDiagnostics] = await Promise.all([
      this.prisma.paymentOrder.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: {
          user: { select: { id: true, phone: true, profile: { select: { name: true } } } },
          booking: { select: { id: true, status: true, paymentStatus: true, startAt: true } },
          course: { select: { id: true, title: true } },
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
          createdAt: true,
          updatedAt: true,
        },
      }),
    ]);

    const paymentsEnabled =
      (this.config.get<string>('PAYMENTS_ENABLED') ?? process.env['PAYMENTS_ENABLED']) === 'true' &&
      (this.config.get<string>('NODE_ENV') ?? process.env['NODE_ENV']) !== 'production';

    return {
      livePaymentsEnabled: paymentsEnabled,
      items: orders.map((o) => ({
        id: o.id,
        purpose: o.purpose,
        provider: o.provider,
        providerOrderId: o.providerOrderId,
        amountMinor: o.amountMinor,
        currency: o.currency,
        status: o.status,
        verifiedAt: o.verifiedAt,
        fulfilledAt: o.fulfilledAt,
        createdAt: o.createdAt,
        user: {
          id: o.user.id,
          name: o.user.profile?.name ?? 'Guest',
          phoneMasked: maskPhone(o.user.phone),
        },
        booking: o.booking,
        course: o.course,
        transactions: o.transactions,
      })),
      failedDiagnostics,
      total,
      page,
      pageSize,
    };
  }
}
