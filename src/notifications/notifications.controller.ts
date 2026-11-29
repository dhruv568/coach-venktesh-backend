import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard, type AuthenticatedRequest } from '../auth/guards/auth.guard.js';
import { NotificationDevicesService } from './notification-devices.service.js';
import { NotificationDispatcherService } from './notification-dispatcher.service.js';
import {
  RegisterDeviceTokenDto,
  UnregisterDeviceTokenDto,
  UserNotificationFeedQueryDto,
} from './notifications.dto.js';

@Controller('notifications')
@UseGuards(AuthGuard)
export class NotificationsController {
  constructor(
    private readonly devices: NotificationDevicesService,
    private readonly dispatcher: NotificationDispatcherService,
  ) {}

  @Post('devices')
  @HttpCode(HttpStatus.OK)
  registerDevice(
    @Req() request: AuthenticatedRequest,
    @Body() dto: RegisterDeviceTokenDto,
  ) {
    return this.devices.registerDevice(request.user.id, request.session.id, dto);
  }

  @Post('devices/unregister')
  @HttpCode(HttpStatus.OK)
  unregisterDevice(
    @Req() request: AuthenticatedRequest,
    @Body() dto: UnregisterDeviceTokenDto,
  ) {
    return this.devices.unregisterDeviceByToken(request.user.id, request.session.id, dto);
  }

  @Delete('devices/current')
  @HttpCode(HttpStatus.OK)
  async unregisterCurrentSessionDevices(@Req() request: AuthenticatedRequest) {
    const count = await this.devices.unregisterDevicesForSession(request.session.id, 'LOGOUT');
    return { unregisteredCount: count };
  }

  @Get('devices/me')
  listMyDevices(@Req() request: AuthenticatedRequest) {
    return this.devices.listMyDevices(request.user.id, request.session.id);
  }

  @Get('me')
  getMyNotifications(
    @Req() request: AuthenticatedRequest,
    @Query() query: UserNotificationFeedQueryDto,
  ) {
    return this.dispatcher.getUserNotificationFeed(request.user.id, query);
  }

  @Get('me/unread-count')
  getMyUnreadCount(@Req() request: AuthenticatedRequest) {
    return this.dispatcher.getUserUnreadNotificationCount(request.user.id);
  }

  @Patch('me/read-all')
  @HttpCode(HttpStatus.OK)
  markAllReadPatch(@Req() request: AuthenticatedRequest) {
    return this.dispatcher.markAllNotificationsAsRead(request.user.id);
  }

  @Post('me/read-all')
  @HttpCode(HttpStatus.OK)
  markAllReadPost(@Req() request: AuthenticatedRequest) {
    return this.dispatcher.markAllNotificationsAsRead(request.user.id);
  }

  @Patch('me/:notificationId/read')
  @HttpCode(HttpStatus.OK)
  markReadPatch(
    @Req() request: AuthenticatedRequest,
    @Param('notificationId', ParseUUIDPipe) notificationId: string,
  ) {
    return this.dispatcher.markNotificationAsRead(request.user.id, notificationId);
  }

  @Post('me/:notificationId/read')
  @HttpCode(HttpStatus.OK)
  markReadPost(
    @Req() request: AuthenticatedRequest,
    @Param('notificationId', ParseUUIDPipe) notificationId: string,
  ) {
    return this.dispatcher.markNotificationAsRead(request.user.id, notificationId);
  }
}
