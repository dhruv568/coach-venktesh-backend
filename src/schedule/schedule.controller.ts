import { Controller, Get, Patch, Param, Body, Query, UseGuards } from '@nestjs/common';
import { ScheduleService } from './schedule.service.js';
import { QueryScheduleDto } from './dto/query-schedule.dto.js';
import { UpdateReminderDto } from './dto/update-reminder.dto.js';
import { AuthGuard } from '../auth/guards/auth.guard.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import type { User, UserProfile } from '../generated/prisma/client.js';

@Controller('me/schedule')
@UseGuards(AuthGuard)
export class ScheduleController {
  constructor(private readonly scheduleService: ScheduleService) {}

  @Get()
  async getMySchedule(
    @CurrentUser() user: User & { profile: UserProfile | null },
    @Query() query: QueryScheduleDto,
  ) {
    return this.scheduleService.getMySchedule(user.id, query);
  }

  @Patch('reminders/:entityId')
  async updateReminder(
    @CurrentUser() user: User & { profile: UserProfile | null },
    @Param('entityId') entityId: string,
    @Body() dto: UpdateReminderDto,
  ) {
    return this.scheduleService.updateReminderPreference(user.id, entityId, dto);
  }
}
