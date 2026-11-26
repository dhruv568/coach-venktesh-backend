import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service.js';
import { QueryScheduleDto } from './dto/query-schedule.dto.js';
import { UpdateReminderDto } from './dto/update-reminder.dto.js';
import {
  BookingStatus,
  RegistrationStatus,
} from '../generated/prisma/client.js';

export type ScheduleItemType = 'CONSULTATION' | 'LIVE_SESSION';

export interface ScheduleItem {
  id: string;
  type: ScheduleItemType;
  title: string;
  description: string;
  startAt: string;
  endAt: string;
  durationMinutes: number;
  status: string;
  instructorOrProvider: string;
  referenceId: string;
  reminderEnabled: boolean;
  canCancel: boolean;
  canReschedule: boolean;
}

@Injectable()
export class ScheduleService {
  constructor(private readonly prisma: PrismaService) {}

  async getMySchedule(userId: string, query: QueryScheduleDto) {
    const now = new Date();
    const timeframe = query.timeframe ?? 'upcoming';

    // 1. Fetch user bookings
    const bookingWhere: Record<string, unknown> = { userId };
    if (timeframe === 'upcoming') {
      bookingWhere['startAt'] = { gte: now };
      bookingWhere['status'] = { in: [BookingStatus.CONFIRMED, BookingStatus.PENDING_PAYMENT] };
    } else if (timeframe === 'past') {
      bookingWhere['OR'] = [
        { endAt: { lt: now } },
        { status: { in: [BookingStatus.COMPLETED, BookingStatus.CANCELLED, BookingStatus.EXPIRED] } },
      ];
    }

    if (query.from || query.to) {
      const dateCond: Record<string, Date> = {};
      if (query.from) dateCond['gte'] = new Date(query.from);
      if (query.to) dateCond['lte'] = new Date(query.to);
      bookingWhere['startAt'] = dateCond;
    }

    const bookings = await this.prisma.booking.findMany({
      where: bookingWhere,
      include: {
        service: true,
      },
    });

    // 2. Fetch user live session registrations
    const liveWhere: Record<string, unknown> = { userId };
    if (timeframe === 'upcoming') {
      liveWhere['status'] = RegistrationStatus.REGISTERED;
      liveWhere['session'] = { endAt: { gte: now } };
    } else if (timeframe === 'past') {
      liveWhere['OR'] = [
        { status: RegistrationStatus.CANCELLED },
        { session: { endAt: { lt: now } } },
      ];
    }

    if (query.from || query.to) {
      const dateCond: Record<string, Date> = {};
      if (query.from) dateCond['gte'] = new Date(query.from);
      if (query.to) dateCond['lte'] = new Date(query.to);
      liveWhere['session'] = {
        ...(liveWhere['session'] as Record<string, unknown> || {}),
        startAt: dateCond,
      };
    }

    const liveRegistrations = await this.prisma.liveSessionRegistration.findMany({
      where: liveWhere,
      include: {
        session: true,
      },
    });

    // 3. Fetch active reminder preferences for this user
    const reminderPreferences = await this.prisma.reminderPreference.findMany({
      where: {
        userId,
        status: 'PENDING',
        isEnabled: true,
      },
    });

    const reminderMap = new Map<string, boolean>();
    for (const rem of reminderPreferences) {
      reminderMap.set(`${rem.entityType}_${rem.entityId}`, rem.isEnabled);
    }

    // 4. Map bookings to standard ScheduleItem
    const consultationItems: ScheduleItem[] = bookings.map((b) => {
      let displayStatus = 'UPCOMING';
      if (b.status === BookingStatus.CANCELLED) displayStatus = 'CANCELLED';
      else if (b.status === BookingStatus.COMPLETED || b.endAt < now) displayStatus = 'COMPLETED';
      else if (b.status === BookingStatus.PENDING_PAYMENT) displayStatus = 'PENDING_PAYMENT';
      else if (b.startAt <= now && b.endAt >= now) displayStatus = 'IN_PROGRESS';

      const remEnabled = reminderMap.get(`BOOKING_${b.id}`) ?? (b.status === BookingStatus.CONFIRMED);

      return {
        id: b.id,
        type: 'CONSULTATION',
        title: b.service.title,
        description: b.service.description,
        startAt: b.startAt.toISOString(),
        endAt: b.endAt.toISOString(),
        durationMinutes: b.service.durationMinutes,
        status: displayStatus,
        instructorOrProvider: 'Dr. Venktesh',
        referenceId: b.consultationServiceId,
        reminderEnabled: remEnabled,
        canCancel: b.status === BookingStatus.CONFIRMED || b.status === BookingStatus.PENDING_PAYMENT,
        canReschedule: b.status === BookingStatus.CONFIRMED || b.status === BookingStatus.PENDING_PAYMENT,
      };
    });

    // 5. Map live registrations to standard ScheduleItem
    const liveItems: ScheduleItem[] = liveRegistrations.map((r) => {
      let displayStatus = 'UPCOMING';
      if (r.status === RegistrationStatus.CANCELLED || r.session.sessionStatus === 'CANCELLED') {
        displayStatus = 'CANCELLED';
      } else if (r.session.sessionStatus === 'COMPLETED' || r.session.endAt < now) {
        displayStatus = 'COMPLETED';
      } else if (r.session.sessionStatus === 'LIVE' || (r.session.startAt <= now && r.session.endAt >= now)) {
        displayStatus = 'LIVE';
      }

      const remEnabled = reminderMap.get(`LIVE_SESSION_${r.sessionId}`) ?? r.reminderEnabled;

      return {
        id: r.id,
        type: 'LIVE_SESSION',
        title: r.session.title,
        description: r.session.description,
        startAt: r.session.startAt.toISOString(),
        endAt: r.session.endAt.toISOString(),
        durationMinutes: r.session.durationMinutes,
        status: displayStatus,
        instructorOrProvider: r.session.instructorName,
        referenceId: r.sessionId,
        reminderEnabled: remEnabled,
        canCancel: r.status === RegistrationStatus.REGISTERED && r.session.endAt > now,
        canReschedule: false,
      };
    });

    // 6. Merge and sort chronologically
    const combined = [...consultationItems, ...liveItems].sort(
      (a, b) => new Date(a.startAt).getTime() - new Date(b.startAt).getTime(),
    );

    return {
      items: combined,
      count: combined.length,
      retrievedAt: now.toISOString(),
    };
  }

  async updateReminderPreference(userId: string, entityId: string, dto: UpdateReminderDto) {
    const existing = await this.prisma.reminderPreference.findFirst({
      where: {
        userId,
        entityId,
      },
    });

    if (!existing) {
      throw new NotFoundException('Reminder preference not found');
    }

    const updated = await this.prisma.reminderPreference.update({
      where: { id: existing.id },
      data: {
        isEnabled: dto.isEnabled !== undefined ? dto.isEnabled : existing.isEnabled,
        minutesBefore: dto.minutesBefore !== undefined ? dto.minutesBefore : existing.minutesBefore,
      },
    });

    return {
      entityId,
      isEnabled: updated.isEnabled,
      minutesBefore: updated.minutesBefore,
      status: updated.status,
    };
  }
}
