import { Injectable, BadRequestException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service.js';
import type { AvailabilityRuleModel, AvailabilityOverrideModel } from '../generated/prisma/models.js';

export interface AvailabilityClient {
  consultationService: { findUnique: PrismaService['consultationService']['findUnique'] };
  availabilityRule: { findMany: PrismaService['availabilityRule']['findMany'] };
  availabilityOverride: { findMany: PrismaService['availabilityOverride']['findMany'] };
  booking: { findFirst: PrismaService['booking']['findFirst'] };
}

export interface CalculatedSlot {
  startAt: string;
  endAt: string;
}

export interface AvailabilityResult {
  serviceId: string;
  serviceTitle: string;
  durationMinutes: number;
  timezone: string;
  slots: CalculatedSlot[];
}

@Injectable()
export class AvailabilityService {
  public static readonly DEFAULT_TIMEZONE = 'Asia/Kolkata';
  public static readonly KOLKATA_OFFSET_MINUTES = 330;
  public static readonly MIN_LEAD_TIME_MINUTES = 120; // 2 hours advance booking notice
  public static readonly MAX_ADVANCE_DAYS = 180;

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Converts a Date to Kolkata local date parts
   */
  toKolkataDateParts(date: Date): { year: number; month: number; day: number; dayOfWeek: number } {
    const kolkataInstant = new Date(date.getTime() + AvailabilityService.KOLKATA_OFFSET_MINUTES * 60 * 1000);
    return {
      year: kolkataInstant.getUTCFullYear(),
      month: kolkataInstant.getUTCMonth(),
      day: kolkataInstant.getUTCDate(),
      dayOfWeek: kolkataInstant.getUTCDay(),
    };
  }

  /**
   * Constructs a UTC Date from Kolkata calendar date and "HH:mm" time
   */
  fromKolkataTime(year: number, month: number, day: number, timeString: string): Date {
    const [hours, minutes] = timeString.split(':').map((val) => parseInt(val, 10));
    if (hours === undefined || minutes === undefined || isNaN(hours) || isNaN(minutes)) {
      throw new BadRequestException('Malformed time string');
    }
    const utcMillis = Date.UTC(year, month, day, hours, minutes) - AvailabilityService.KOLKATA_OFFSET_MINUTES * 60 * 1000;
    return new Date(utcMillis);
  }

  async getServiceAvailability(
    serviceId: string,
    fromString: string,
    toString: string,
    _requestedTimezone?: string,
  ): Promise<AvailabilityResult> {
    const service = await this.prisma.consultationService.findUnique({
      where: { id: serviceId },
    });

    if (!service || !service.isActive) {
      throw new NotFoundException('Consultation service not found or inactive');
    }

    const fromDate = new Date(fromString);
    const toDate = new Date(toString);

    if (isNaN(fromDate.getTime()) || isNaN(toDate.getTime())) {
      throw new BadRequestException('Invalid date parameters');
    }

    if (toDate < fromDate) {
      throw new BadRequestException('The "to" date must be after the "from" date');
    }

    const maxRangeMs = 62 * 24 * 60 * 60 * 1000; // max 62 days per query
    if (toDate.getTime() - fromDate.getTime() > maxRangeMs) {
      throw new BadRequestException('Query window cannot exceed 62 days');
    }

    const now = new Date();
    const minBookingInstant = new Date(now.getTime() + AvailabilityService.MIN_LEAD_TIME_MINUTES * 60 * 1000);
    const maxBookingInstant = new Date(now.getTime() + AvailabilityService.MAX_ADVANCE_DAYS * 24 * 60 * 60 * 1000);

    // Fetch availability rules: service-specific or default (serviceId = null)
    const rules = await this.prisma.availabilityRule.findMany({
      where: {
        OR: [{ serviceId: service.id }, { serviceId: null }],
        isActive: true,
      },
    });

    // Fetch overrides for this window
    const overrides = await this.prisma.availabilityOverride.findMany({
      where: {
        OR: [{ serviceId: service.id }, { serviceId: null }],
        overrideDate: {
          gte: fromDate,
          lte: toDate,
        },
      },
    });

    // Fetch existing active bookings that intersect this window
    const activeBookings = await this.prisma.booking.findMany({
      where: {
        status: { in: ['CONFIRMED', 'PENDING_PAYMENT'] },
        startAt: { lt: toDate },
        endAt: { gt: fromDate },
        OR: [
          { status: 'CONFIRMED' },
          { expiresAt: { gt: now } },
        ],
      },
      select: {
        startAt: true,
        endAt: true,
      },
    });

    const calculatedSlots: CalculatedSlot[] = [];

    // Iterate through days in Kolkata timezone
    let currentCursor = new Date(fromDate);
    while (currentCursor <= toDate) {
      const { year, month, day, dayOfWeek } = this.toKolkataDateParts(currentCursor);

      // Find rule for this day of week (prefer service-specific rule if available)
      const serviceRules = rules.filter((r) => r.serviceId === service.id && r.dayOfWeek === dayOfWeek);
      const dayRules = serviceRules.length > 0 ? serviceRules : rules.filter((r) => r.serviceId === null && r.dayOfWeek === dayOfWeek);

      // Check day override
      const dayOverrides = overrides.filter((o) => {
        const oParts = this.toKolkataDateParts(o.overrideDate);
        return oParts.year === year && oParts.month === month && oParts.day === day;
      });

      const fullDayBlocked = dayOverrides.some((o) => o.isUnavailable && !o.startTime && !o.endTime);

      if (!fullDayBlocked && dayRules.length > 0) {
        for (const rule of dayRules) {
          const ruleStartUtc = this.fromKolkataTime(year, month, day, rule.startTime);
          const ruleEndUtc = this.fromKolkataTime(year, month, day, rule.endTime);

          const stepMinutes = service.durationMinutes;
          let slotStart = new Date(ruleStartUtc);

          while (slotStart.getTime() + stepMinutes * 60 * 1000 <= ruleEndUtc.getTime()) {
            const slotEnd = new Date(slotStart.getTime() + stepMinutes * 60 * 1000);

            // Check if slot falls within lead time and advance booking boundaries
            if (slotStart >= minBookingInstant && slotEnd <= maxBookingInstant && slotStart >= fromDate && slotEnd <= toDate) {
              // Check partial day overrides
              const isOverridden = dayOverrides.some((o) => {
                if (!o.isUnavailable || !o.startTime || !o.endTime) return false;
                const oStart = this.fromKolkataTime(year, month, day, o.startTime);
                const oEnd = this.fromKolkataTime(year, month, day, o.endTime);
                return slotStart < oEnd && slotEnd > oStart;
              });

              if (!isOverridden) {
                // Check collision with existing active bookings
                const hasCollision = activeBookings.some((b) => slotStart < b.endAt && slotEnd > b.startAt);

                if (!hasCollision) {
                  calculatedSlots.push({
                    startAt: slotStart.toISOString(),
                    endAt: slotEnd.toISOString(),
                  });
                }
              }
            }

            // Advance slot
            slotStart = new Date(slotStart.getTime() + stepMinutes * 60 * 1000);
          }
        }
      }

      // Advance by 1 calendar day
      currentCursor = new Date(currentCursor.getTime() + 24 * 60 * 60 * 1000);
    }

    return {
      serviceId: service.id,
      serviceTitle: service.title,
      durationMinutes: service.durationMinutes,
      timezone: AvailabilityService.DEFAULT_TIMEZONE,
      slots: calculatedSlots,
    };
  }

  /**
   * Validates if a specific proposed slot is available and strictly valid
   */
  async validateSlotAvailability(
    serviceId: string,
    startAt: Date,
    endAt: Date,
    excludeBookingId?: string,
    client: AvailabilityClient = this.prisma,
  ): Promise<boolean> {
    const now = new Date();
    const minLeadInstant = new Date(now.getTime() + AvailabilityService.MIN_LEAD_TIME_MINUTES * 60 * 1000);
    if (startAt < minLeadInstant) {
      throw new BadRequestException('Appointments cannot be booked in the past or within 2 hours of start time');
    }

    if (endAt <= startAt) {
      throw new BadRequestException('End time must be after start time');
    }

    const service = await client.consultationService.findUnique({
      where: { id: serviceId },
    });
    if (!service || !service.isActive) {
      throw new NotFoundException('Service not found or inactive');
    }

    const duration = (endAt.getTime() - startAt.getTime()) / (60 * 1000);
    if (Math.round(duration) !== service.durationMinutes) {
      throw new BadRequestException(`Appointment duration must be exactly ${service.durationMinutes} minutes`);
    }

    // Validate slot falls within availability rules
    const { year, month, day, dayOfWeek } = this.toKolkataDateParts(startAt);
    const rules = await client.availabilityRule.findMany({
      where: {
        OR: [{ serviceId: service.id }, { serviceId: null }],
        dayOfWeek,
        isActive: true,
      },
    });

    const serviceRules = rules.filter((r: AvailabilityRuleModel) => r.serviceId === service.id);
    const dayRules = serviceRules.length > 0 ? serviceRules : rules.filter((r: AvailabilityRuleModel) => r.serviceId === null);
    if (dayRules.length === 0) {
      return false;
    }

    const withinRule = dayRules.some((rule: AvailabilityRuleModel) => {
      const ruleStartUtc = this.fromKolkataTime(year, month, day, rule.startTime);
      const ruleEndUtc = this.fromKolkataTime(year, month, day, rule.endTime);
      return startAt >= ruleStartUtc && endAt <= ruleEndUtc;
    });

    if (!withinRule) {
      return false;
    }

    // Check availability overrides for this date
    const windowStart = new Date(startAt.getTime() - 24 * 60 * 60 * 1000);
    const windowEnd = new Date(endAt.getTime() + 24 * 60 * 60 * 1000);
    const overrides = await client.availabilityOverride.findMany({
      where: {
        OR: [{ serviceId: service.id }, { serviceId: null }],
        overrideDate: {
          gte: windowStart,
          lte: windowEnd,
        },
      },
    });

    const dayOverrides = overrides.filter((o: AvailabilityOverrideModel) => {
      const oParts = this.toKolkataDateParts(o.overrideDate);
      return oParts.year === year && oParts.month === month && oParts.day === day;
    });

    const fullDayBlocked = dayOverrides.some((o: AvailabilityOverrideModel) => o.isUnavailable && !o.startTime && !o.endTime);
    if (fullDayBlocked) {
      return false;
    }

    const partialDayBlocked = dayOverrides.some((o: AvailabilityOverrideModel) => {
      if (!o.isUnavailable || !o.startTime || !o.endTime) return false;
      const oStart = this.fromKolkataTime(year, month, day, o.startTime);
      const oEnd = this.fromKolkataTime(year, month, day, o.endTime);
      return startAt < oEnd && endAt > oStart;
    });

    if (partialDayBlocked) {
      return false;
    }

    // Check collision with active bookings
    const collision = await client.booking.findFirst({
      where: {
        id: excludeBookingId ? { not: excludeBookingId } : undefined,
        status: { in: ['CONFIRMED', 'PENDING_PAYMENT'] },
        startAt: { lt: endAt },
        endAt: { gt: startAt },
        OR: [
          { status: 'CONFIRMED' },
          { expiresAt: { gt: now } },
        ],
      },
    });

    return !collision;
  }
}
