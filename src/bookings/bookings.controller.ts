import { Controller, Get, Post, Body, Param, ParseUUIDPipe, Query, UseGuards } from '@nestjs/common';
import { BookingsService } from './bookings.service.js';
import { CreateBookingDto } from './dto/create-booking.dto.js';
import { CancelBookingDto } from './dto/cancel-booking.dto.js';
import { RescheduleBookingDto } from './dto/reschedule-booking.dto.js';
import { QueryBookingsDto } from './dto/query-bookings.dto.js';
import { AuthGuard } from '../auth/guards/auth.guard.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import type { User, UserProfile } from '../generated/prisma/client.js';
import { FeatureFlagGuard, RequireFeature } from '../remote-config/feature-flag.guard.js';

@Controller('bookings')
@UseGuards(AuthGuard, FeatureFlagGuard)
@RequireFeature('bookings_enabled')
export class BookingsController {
  constructor(private readonly bookingsService: BookingsService) {}

  @Post()
  async createBooking(
    @CurrentUser() user: User & { profile: UserProfile | null },
    @Body() dto: CreateBookingDto,
  ) {
    return this.bookingsService.createBooking(user.id, dto);
  }

  @Get('me')
  async getMyBookings(
    @CurrentUser() user: User & { profile: UserProfile | null },
    @Query() query: QueryBookingsDto,
  ) {
    return this.bookingsService.getUserBookings(user.id, query);
  }

  @Get(':bookingId')
  async getBooking(
    @CurrentUser() user: User & { profile: UserProfile | null },
    @Param('bookingId', ParseUUIDPipe) bookingId: string,
  ) {
    return this.bookingsService.getBookingById(user.id, bookingId);
  }

  @Post(':bookingId/cancel')
  async cancelBooking(
    @CurrentUser() user: User & { profile: UserProfile | null },
    @Param('bookingId', ParseUUIDPipe) bookingId: string,
    @Body() dto: CancelBookingDto,
  ) {
    return this.bookingsService.cancelBooking(user.id, bookingId, dto.reason);
  }

  @Post(':bookingId/reschedule')
  async rescheduleBooking(
    @CurrentUser() user: User & { profile: UserProfile | null },
    @Param('bookingId', ParseUUIDPipe) bookingId: string,
    @Body() dto: RescheduleBookingDto,
  ) {
    return this.bookingsService.rescheduleBooking(user.id, bookingId, dto.newStartAt);
  }

  @Post(':bookingId/join')
  async joinBooking(
    @CurrentUser() user: User & { profile: UserProfile | null },
    @Param('bookingId', ParseUUIDPipe) bookingId: string,
  ) {
    return this.bookingsService.joinBooking(user.id, bookingId);
  }
}
