import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from '../database/prisma.service.js';
import { AvailabilityService } from './availability.service.js';
import { CreateBookingDto } from './dto/create-booking.dto.js';
import { QueryBookingsDto } from './dto/query-bookings.dto.js';
import { ZoomService } from '../zoom/zoom.service.js';
import { NotificationHooksService } from '../notifications/notification-hooks.service.js';
import { BookingStatus, BookingPaymentStatus } from '../generated/prisma/client.js';

export interface PaginatedResult<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

@Injectable()
export class BookingsService {
  public static readonly PENDING_RESERVATION_MINUTES = 15;

  constructor(
    private readonly prisma: PrismaService,
    private readonly availabilityService: AvailabilityService,
    private readonly zoom: ZoomService,
    @Optional() private readonly notifications?: NotificationHooksService,
  ) {}

  private sanitizeBookingForUser<T extends Record<string, unknown>>(
    booking: T,
  ): Omit<
    T,
    'zoomStartUrl' | 'zoomSyncError' | 'zoomMeetingId' | 'zoomMeetingUuid' | 'zoomJoinUrl' | 'zoomPasscode'
  > & { hasZoomMeeting: boolean } {
    const safe = { ...booking };
    const hasZoomMeeting = Boolean(safe['zoomMeetingId'] || safe['zoomJoinUrl']);
    delete safe['zoomStartUrl'];
    delete safe['zoomSyncError'];
    delete safe['zoomMeetingId'];
    delete safe['zoomMeetingUuid'];
    delete safe['zoomJoinUrl'];
    delete safe['zoomPasscode'];
    return {
      ...(safe as Omit<
        T,
        'zoomStartUrl' | 'zoomSyncError' | 'zoomMeetingId' | 'zoomMeetingUuid' | 'zoomJoinUrl' | 'zoomPasscode'
      >),
      hasZoomMeeting,
    };
  }

  async createBooking(userId: string, dto: CreateBookingDto) {
    const startAt = new Date(dto.startAt);
    if (isNaN(startAt.getTime())) {
      throw new BadRequestException('Invalid startAt date format');
    }

    const now = new Date();
    const minLead = new Date(now.getTime() + AvailabilityService.MIN_LEAD_TIME_MINUTES * 60 * 1000);
    if (startAt < minLead) {
      throw new BadRequestException('Appointments must be booked at least 2 hours in advance');
    }

    // Idempotency check before transaction
    if (dto.idempotencyKey) {
      const existing = await this.prisma.booking.findUnique({
        where: { idempotencyKey: dto.idempotencyKey },
        include: { service: true },
      });
      if (existing) {
        if (existing.userId !== userId) {
          throw new ConflictException('Idempotency key collision');
        }
        return this.sanitizeBookingForUser(existing);
      }
    }

    // Execute atomic booking creation within interactive transaction
    return this.prisma.$transaction(async (tx) => {
      // 1. Transaction-level advisory lock to serialize concurrent bookings for the schedule
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('booking_schedule_lock'))`;

      // 2. Fetch service details
      const service = await tx.consultationService.findUnique({
        where: { id: dto.consultationServiceId },
      });
      if (!service || !service.isActive) {
        throw new NotFoundException('Consultation service not found or inactive');
      }

      const endAt = new Date(startAt.getTime() + service.durationMinutes * 60 * 1000);

      // 3. Strict conflict detection: check for any active, unexpired booking overlapping [startAt, endAt)
      const overlapping = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM bookings
        WHERE status IN ('CONFIRMED', 'PENDING_PAYMENT')
          AND (status != 'PENDING_PAYMENT' OR expires_at > ${now})
          AND start_at < ${endAt}
          AND end_at > ${startAt}
        FOR UPDATE
      `;

      if (overlapping.length > 0) {
        throw new ConflictException('The selected appointment time slot is already booked. Please choose another slot.');
      }

      // 4. Validate slot adheres to availability rules & lead time
      const isAvailable = await this.availabilityService.validateSlotAvailability(
        service.id,
        startAt,
        endAt,
        undefined,
        tx,
      );
      if (!isAvailable) {
        throw new ConflictException('The selected slot is outside standard availability or has a conflict');
      }

      // 5. Determine status and payment status based on authoritative server price
      const isFree = service.priceMinor === 0;
      const status: BookingStatus = isFree ? BookingStatus.CONFIRMED : BookingStatus.PENDING_PAYMENT;
      const paymentStatus: BookingPaymentStatus = isFree
        ? BookingPaymentStatus.NOT_REQUIRED
        : BookingPaymentStatus.PENDING;
      const expiresAt = isFree
        ? null
        : new Date(now.getTime() + BookingsService.PENDING_RESERVATION_MINUTES * 60 * 1000);

      // 6. Create booking
      const booking = await tx.booking.create({
        data: {
          userId,
          consultationServiceId: service.id,
          startAt,
          endAt,
          status,
          paymentStatus,
          priceMinorSnapshot: service.priceMinor,
          currency: service.currency,
          expiresAt,
          clientNotes: dto.clientNotes,
          idempotencyKey: dto.idempotencyKey,
        },
        include: {
          service: {
            select: {
              id: true,
              title: true,
              slug: true,
              durationMinutes: true,
              priceMinor: true,
              currency: true,
            },
          },
        },
      });

      // 7. Seed foundation reminder preference (60 minutes prior)
      const reminderInstant = new Date(startAt.getTime() - 60 * 60 * 1000);
      if (reminderInstant > now) {
        await tx.reminderPreference.create({
          data: {
            userId,
            entityType: 'BOOKING',
            entityId: booking.id,
            minutesBefore: 60,
            channel: 'IN_APP',
            isEnabled: true,
            scheduledFor: reminderInstant,
            status: 'PENDING',
          },
        });
      }

      if (booking.status === BookingStatus.CONFIRMED) {
        await this.notifications?.prepareBookingConfirmed(
          {
            id: booking.id,
            userId,
            serviceTitle: service.title,
            startAt: booking.startAt,
          },
          tx,
        );
      }

      return this.sanitizeBookingForUser(booking);
    });
  }

  async cancelBooking(userId: string, bookingId: string, reason?: string) {
    return this.prisma.$transaction(async (tx) => {
      const booking = await tx.booking.findUnique({
        where: { id: bookingId },
        include: { service: true },
      });

      if (!booking || booking.userId !== userId) {
        throw new NotFoundException('Booking not found');
      }

      if (booking.status === BookingStatus.CANCELLED) {
        return this.sanitizeBookingForUser(booking);
      }

      if (booking.status === BookingStatus.COMPLETED || booking.status === BookingStatus.EXPIRED) {
        throw new BadRequestException('Cannot cancel a completed or expired booking');
      }

      const updated = await tx.booking.update({
        where: { id: bookingId },
        data: {
          status: BookingStatus.CANCELLED,
          cancelledAt: new Date(),
          cancellationReason: reason ?? 'Cancelled by user',
        },
        include: {
          service: {
            select: {
              id: true,
              title: true,
              slug: true,
              durationMinutes: true,
              priceMinor: true,
              currency: true,
            },
          },
        },
      });

      // Invalidate any pending reminder preferences for this cancelled booking
      await tx.reminderPreference.updateMany({
        where: {
          entityType: 'BOOKING',
          entityId: bookingId,
          status: 'PENDING',
        },
        data: {
          status: 'CANCELLED',
        },
      });

      if (booking.zoomMeetingId && this.zoom.isEnabled()) {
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

      await this.notifications?.prepareBookingCancelled(
        {
          id: bookingId,
          userId,
          serviceTitle: booking.service.title,
          reason: reason ?? 'Cancelled by user',
        },
        tx,
      );

      return this.sanitizeBookingForUser(updated);
    });
  }

  async rescheduleBooking(userId: string, bookingId: string, newStartAtString: string) {
    const newStartAt = new Date(newStartAtString);
    if (isNaN(newStartAt.getTime())) {
      throw new BadRequestException('Invalid newStartAt date format');
    }

    const now = new Date();
    const minLead = new Date(now.getTime() + AvailabilityService.MIN_LEAD_TIME_MINUTES * 60 * 1000);
    if (newStartAt < minLead) {
      throw new BadRequestException('Rescheduled appointments must be at least 2 hours in advance');
    }

    return this.prisma.$transaction(async (tx) => {
      // 1. Transaction-level advisory lock
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('booking_schedule_lock'))`;

      const booking = await tx.booking.findUnique({
        where: { id: bookingId },
        include: { service: true },
      });

      if (!booking || booking.userId !== userId) {
        throw new NotFoundException('Booking not found');
      }

      if (booking.status !== BookingStatus.CONFIRMED && booking.status !== BookingStatus.PENDING_PAYMENT) {
        throw new BadRequestException('Only confirmed or active bookings can be rescheduled');
      }

      const newEndAt = new Date(newStartAt.getTime() + booking.service.durationMinutes * 60 * 1000);

      // 2. Check collision excluding current booking id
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

      // Validate new slot adheres to availability rules & lead time
      const isAvailable = await this.availabilityService.validateSlotAvailability(
        booking.consultationServiceId,
        newStartAt,
        newEndAt,
        bookingId,
        tx,
      );
      if (!isAvailable) {
        throw new ConflictException('The requested rescheduling slot is outside standard availability or has a conflict');
      }

      // 3. Update booking
      const updated = await tx.booking.update({
        where: { id: bookingId },
        data: {
          startAt: newStartAt,
          endAt: newEndAt,
          rescheduledFromId: booking.id,
        },
        include: {
          service: {
            select: {
              id: true,
              title: true,
              slug: true,
              durationMinutes: true,
              priceMinor: true,
              currency: true,
            },
          },
        },
      });

      // 4. Update reminder preferences to match new start time
      const reminderInstant = new Date(newStartAt.getTime() - 60 * 60 * 1000);
      if (reminderInstant > now) {
        await tx.reminderPreference.updateMany({
          where: {
            entityType: 'BOOKING',
            entityId: bookingId,
            status: 'PENDING',
          },
          data: {
            scheduledFor: reminderInstant,
          },
        });
      }

      if (booking.zoomMeetingId && this.zoom.isEnabled()) {
        try {
          const synced = await this.zoom.updateMeeting(booking.zoomMeetingId, {
            startAt: newStartAt,
            durationMinutes: booking.service.durationMinutes,
            timezone: 'Asia/Kolkata',
          });
          await tx.booking.update({
            where: { id: bookingId },
            data: {
              zoomJoinUrl: synced.joinUrl,
              ...(synced.password !== undefined ? { zoomPasscode: synced.password } : {}),
              ...(synced.startUrl ? { zoomStartUrl: synced.startUrl } : {}),
              zoomLastSyncedAt: new Date(),
              zoomSyncError: null,
            },
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message.slice(0, 300) : 'Zoom reschedule sync failed';
          await tx.booking.update({
            where: { id: bookingId },
            data: { zoomSyncError: msg, zoomLastSyncedAt: new Date() },
          });
        }
      }

      await this.notifications?.prepareBookingRescheduled(
        {
          id: bookingId,
          userId,
          serviceTitle: booking.service.title,
          previousStartAt: booking.startAt,
          newStartAt,
        },
        tx,
      );

      return this.sanitizeBookingForUser(updated);
    });
  }

  async getUserBookings(userId: string, query: QueryBookingsDto): Promise<PaginatedResult<unknown>> {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 20;
    const skip = (page - 1) * pageSize;
    const now = new Date();

    const where: Record<string, unknown> = { userId };

    if (query.status) {
      where['status'] = query.status;
    }

    if (query.timeframe === 'upcoming') {
      where['startAt'] = { gte: now };
      if (!query.status) {
        where['status'] = { in: [BookingStatus.CONFIRMED, BookingStatus.PENDING_PAYMENT] };
      }
    } else if (query.timeframe === 'past') {
      where['OR'] = [
        { endAt: { lt: now } },
        { status: { in: [BookingStatus.COMPLETED, BookingStatus.CANCELLED, BookingStatus.EXPIRED] } },
      ];
    }

    const [items, total] = await Promise.all([
      this.prisma.booking.findMany({
        where,
        skip,
        take: pageSize,
        orderBy: { startAt: query.timeframe === 'past' ? 'desc' : 'asc' },
        include: {
          service: {
            select: {
              id: true,
              title: true,
              slug: true,
              durationMinutes: true,
              priceMinor: true,
              currency: true,
            },
          },
        },
      }),
      this.prisma.booking.count({ where }),
    ]);

    return {
      items: items.map((item) => this.sanitizeBookingForUser(item)),
      total,
      page,
      pageSize,
    };
  }

  async getBookingById(userId: string, bookingId: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        service: {
          select: {
            id: true,
            title: true,
            slug: true,
            description: true,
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
            profile: {
              select: {
                name: true,
                email: true,
              },
            },
          },
        },
      },
    });

    if (!booking || booking.userId !== userId) {
      throw new NotFoundException('Booking not found');
    }

    return this.sanitizeBookingForUser(booking);
  }

  async joinBooking(userId: string, bookingId: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        service: { select: { title: true } },
        user: { select: { profile: { select: { name: true } } } },
      },
    });
    if (!booking || booking.userId !== userId) {
      throw new NotFoundException('Booking not found');
    }
    if (booking.status === BookingStatus.CANCELLED || booking.status === BookingStatus.EXPIRED) {
      throw new BadRequestException('Cannot join a cancelled or expired consultation booking');
    }
    if (booking.status === BookingStatus.COMPLETED || booking.endAt <= new Date()) {
      throw new BadRequestException('This consultation booking has already ended');
    }
    if (
      booking.status !== BookingStatus.CONFIRMED ||
      (booking.paymentStatus !== BookingPaymentStatus.PAID &&
        booking.paymentStatus !== BookingPaymentStatus.NOT_REQUIRED)
    ) {
      throw new BadRequestException('Booking must be confirmed before joining');
    }
    if (!booking.zoomMeetingId && !booking.zoomJoinUrl) {
      throw new ServiceUnavailableException({
        code: 'ZOOM_MEETING_UNAVAILABLE',
        message: 'Live consultation room is not ready for this booking yet',
      });
    }

    const sdkAuth = this.zoom.generateMeetingSdkJoinPayload({
      meetingIdOrUrl: booking.zoomMeetingId ?? booking.zoomJoinUrl,
      passcode: booking.zoomPasscode,
      displayName: booking.user?.profile?.name,
      customMeetingTitle: booking.service.title,
    });

    // Never return raw joinUrl, zoomStartUrl, or SDK secrets to the user.
    return {
      bookingId: booking.id,
      title: booking.service.title,
      startAt: booking.startAt,
      endAt: booking.endAt,
      sdkAuth,
    };
  }
}
