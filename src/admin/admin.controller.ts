import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import type { User } from '../generated/prisma/client.js';
import { AuthGuard } from '../auth/guards/auth.guard.js';
import { PermissionsGuard } from '../auth/guards/permissions.guard.js';
import { RecentAuthGuard } from '../auth/guards/recent-auth.guard.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { RequirePermissions } from '../auth/decorators/permissions.decorator.js';
import { RequireRecentAuth } from '../auth/decorators/recent-auth.decorator.js';
import {
  AdminAuditLogsQueryDto,
  AdminAuthFailuresQueryDto,
  AdminBookingsQueryDto,
  AdminCancelLiveSessionDto,
  AdminConfigureParticipantsDto,
  AdminCoursesQueryDto,
  AdminCreateConsultationDto,
  AdminCreateLiveSessionDto,
  AdminGrantEnrollmentDto,
  AdminLiveSessionsQueryDto,
  AdminPageQueryDto,
  AdminPaymentsQueryDto,
  AdminRescheduleBookingDto,
  AdminUpdateBookingStatusDto,
  AdminUpdateConsultationDto,
  AdminUpdateEnrollmentStatusDto,
  AdminUpdateLiveSessionDto,
  AdminUsersQueryDto,
  AdminZoomMeetingsQueryDto,
  ArchiveLessonVideoDto,
  CreateCategoryDto,
  CreateCourseDto,
  CreateCourseModuleDto,
  CreateLessonDto,
  CreateMuxUploadDto,
  ExecuteRepairActionDto,
  PreviewRepairActionDto,
  ReorderLessonsDto,
  UpdateCategoryDto,
  UpdateCourseDto,
  UpdateCourseModuleDto,
  UpdateLessonDto,
  UpdatePublicationDto,
  UpdateUserRoleDto,
  UpdateUserStatusDto,
} from './admin.dto.js';
import { AdminDashboardService } from './admin-dashboard.service.js';
import { AdminUsersService } from './admin-users.service.js';
import { AdminCoursesService } from './admin-courses.service.js';
import { AdminOperationsService } from './admin-operations.service.js';
import { TroubleshootingService } from './troubleshooting.service.js';
import { AuditService } from './audit.service.js';
import { NotificationDispatcherService } from '../notifications/notification-dispatcher.service.js';
import {
  AdminNotificationCampaignInputDto,
  AdminNotificationsQueryDto,
} from '../notifications/notifications.dto.js';

@Controller('admin')
@UseGuards(AuthGuard, PermissionsGuard, RecentAuthGuard)
export class AdminController {
  constructor(
    private readonly dashboard: AdminDashboardService,
    private readonly users: AdminUsersService,
    private readonly courses: AdminCoursesService,
    private readonly operations: AdminOperationsService,
    private readonly troubleshooting: TroubleshootingService,
    private readonly audit: AuditService,
    private readonly notificationDispatcher: NotificationDispatcherService,
  ) {}

  private requestId(req: Request): string {
    return (req.res?.locals['requestId'] as string | undefined) ?? 'unknown';
  }

  // Phase 2: Dashboard
  @Get('dashboard')
  @RequirePermissions('dashboard:read')
  getDashboard() {
    return this.dashboard.getOverview();
  }

  // Phase 3: User Management
  @Get('users')
  @RequirePermissions('users:read')
  listUsers(@Query() query: AdminUsersQueryDto) {
    return this.users.listUsers(query);
  }

  @Get('users/auth-failures')
  @RequirePermissions('users:read')
  listAuthFailures(@Query() query: AdminAuthFailuresQueryDto) {
    return this.users.listAuthFailures(query);
  }

  @Get('roles/permissions')
  @RequirePermissions('users:read')
  getRolePermissionsMatrix() {
    return this.users.getRolePermissionsMatrix();
  }

  @Get('users/:userId')
  @RequirePermissions('users:read')
  getUser(@Param('userId', ParseUUIDPipe) userId: string) {
    return this.users.getUserDetail(userId);
  }

  @Patch('users/:userId/status')
  @RequirePermissions('users:suspend')
  @RequireRecentAuth({ requireConfirmationHeader: true })
  updateUserStatus(
    @CurrentUser() actor: User,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() dto: UpdateUserStatusDto,
    @Req() req: Request,
  ) {
    return this.users.updateUserStatus(actor, userId, dto, this.requestId(req));
  }

  @Post('users/:userId/revoke-sessions')
  @RequirePermissions('users:revoke_sessions')
  @RequireRecentAuth({ requireConfirmationHeader: true })
  revokeUserSessions(
    @CurrentUser() actor: User,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Req() req: Request,
  ) {
    return this.users.revokeUserSessions(actor, userId, this.requestId(req));
  }

  @Patch('users/:userId/role')
  @RequirePermissions('users:manage_roles')
  @RequireRecentAuth({ requireConfirmationHeader: true })
  updateUserRole(
    @CurrentUser() actor: User,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() dto: UpdateUserRoleDto,
    @Req() req: Request,
  ) {
    return this.users.updateUserRole(actor, userId, dto, this.requestId(req));
  }

  // Phase 4: Categories, Courses, Modules, Lessons
  @Get('categories')
  @RequirePermissions('courses:read')
  listCategories(@Query() query: AdminPageQueryDto) {
    return this.courses.listCategories(query);
  }

  @Post('categories')
  @RequirePermissions('courses:write')
  createCategory(
    @CurrentUser() actor: User,
    @Body() dto: CreateCategoryDto,
    @Req() req: Request,
  ) {
    return this.courses.createCategory(actor, dto, this.requestId(req));
  }

  @Patch('categories/:id')
  @RequirePermissions('courses:write')
  updateCategory(
    @CurrentUser() actor: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCategoryDto,
    @Req() req: Request,
  ) {
    return this.courses.updateCategory(actor, id, dto, this.requestId(req));
  }

  @Get('courses')
  @RequirePermissions('courses:read')
  listCourses(@Query() query: AdminCoursesQueryDto) {
    return this.courses.listCourses(query);
  }

  @Get('courses/:courseId')
  @RequirePermissions('courses:read')
  getCourse(@Param('courseId', ParseUUIDPipe) courseId: string) {
    return this.courses.getCourseDetail(courseId);
  }

  @Post('courses')
  @RequirePermissions('courses:write')
  createCourse(
    @CurrentUser() actor: User,
    @Body() dto: CreateCourseDto,
    @Req() req: Request,
  ) {
    return this.courses.createCourse(actor, dto, this.requestId(req));
  }

  @Patch('courses/:courseId')
  @RequirePermissions('courses:write')
  updateCourse(
    @CurrentUser() actor: User,
    @Param('courseId', ParseUUIDPipe) courseId: string,
    @Body() dto: UpdateCourseDto,
    @Req() req: Request,
  ) {
    return this.courses.updateCourse(actor, courseId, dto, this.requestId(req));
  }

  @Post('courses/:courseId/publication')
  @RequirePermissions('courses:write')
  setCoursePublication(
    @CurrentUser() actor: User,
    @Param('courseId', ParseUUIDPipe) courseId: string,
    @Body() dto: UpdatePublicationDto,
    @Req() req: Request,
  ) {
    return this.courses.setCoursePublication(actor, courseId, dto, this.requestId(req));
  }

  @Post('courses/:courseId/archive')
  @RequirePermissions('courses:archive')
  @RequireRecentAuth({ requireConfirmationHeader: true })
  archiveCourse(
    @CurrentUser() actor: User,
    @Param('courseId', ParseUUIDPipe) courseId: string,
    @Req() req: Request,
  ) {
    return this.courses.archiveCourse(actor, courseId, this.requestId(req));
  }

  @Post('courses/:courseId/modules')
  @RequirePermissions('courses:write')
  createModule(
    @CurrentUser() actor: User,
    @Param('courseId', ParseUUIDPipe) courseId: string,
    @Body() dto: CreateCourseModuleDto,
    @Req() req: Request,
  ) {
    return this.courses.createModule(actor, courseId, dto, this.requestId(req));
  }

  @Patch('courses/:courseId/modules/:moduleId')
  @RequirePermissions('courses:write')
  updateModule(
    @CurrentUser() actor: User,
    @Param('courseId', ParseUUIDPipe) courseId: string,
    @Param('moduleId', ParseUUIDPipe) moduleId: string,
    @Body() dto: UpdateCourseModuleDto,
    @Req() req: Request,
  ) {
    return this.courses.updateModule(actor, courseId, moduleId, dto, this.requestId(req));
  }

  @Delete('courses/:courseId/modules/:moduleId')
  @RequirePermissions('courses:write')
  deleteModule(
    @CurrentUser() actor: User,
    @Param('courseId', ParseUUIDPipe) courseId: string,
    @Param('moduleId', ParseUUIDPipe) moduleId: string,
    @Req() req: Request,
  ) {
    return this.courses.deleteModule(actor, courseId, moduleId, this.requestId(req));
  }

  @Post('courses/:courseId/lessons')
  @RequirePermissions('courses:write')
  createLesson(
    @CurrentUser() actor: User,
    @Param('courseId', ParseUUIDPipe) courseId: string,
    @Body() dto: CreateLessonDto,
    @Req() req: Request,
  ) {
    return this.courses.createLesson(actor, courseId, dto, this.requestId(req));
  }

  @Patch('courses/:courseId/lessons/:lessonId')
  @RequirePermissions('courses:write')
  updateLesson(
    @CurrentUser() actor: User,
    @Param('courseId', ParseUUIDPipe) courseId: string,
    @Param('lessonId', ParseUUIDPipe) lessonId: string,
    @Body() dto: UpdateLessonDto,
    @Req() req: Request,
  ) {
    return this.courses.updateLesson(actor, courseId, lessonId, dto, this.requestId(req));
  }

  @Put('courses/:courseId/lessons/reorder')
  @RequirePermissions('courses:write')
  reorderLessons(
    @CurrentUser() actor: User,
    @Param('courseId', ParseUUIDPipe) courseId: string,
    @Body() dto: ReorderLessonsDto,
    @Req() req: Request,
  ) {
    return this.courses.reorderLessons(actor, courseId, dto, this.requestId(req));
  }

  @Post('courses/:courseId/lessons/:lessonId/publish')
  @RequirePermissions('courses:write')
  publishLesson(
    @CurrentUser() actor: User,
    @Param('courseId', ParseUUIDPipe) courseId: string,
    @Param('lessonId', ParseUUIDPipe) lessonId: string,
    @Req() req: Request,
  ) {
    return this.courses.publishLesson(actor, courseId, lessonId, this.requestId(req));
  }

  @Post('courses/:courseId/lessons/:lessonId/mux-upload')
  @RequirePermissions('courses:write')
  prepareMuxUpload(
    @CurrentUser() actor: User,
    @Param('courseId', ParseUUIDPipe) courseId: string,
    @Param('lessonId', ParseUUIDPipe) lessonId: string,
    @Body() dto: CreateMuxUploadDto,
    @Req() req: Request,
  ) {
    return this.courses.prepareMuxUpload(actor, courseId, lessonId, dto, this.requestId(req));
  }

  @Post('courses/:courseId/lessons/:lessonId/mux-upload/cancel')
  @RequirePermissions('courses:write')
  cancelMuxUpload(
    @CurrentUser() actor: User,
    @Param('courseId', ParseUUIDPipe) courseId: string,
    @Param('lessonId', ParseUUIDPipe) lessonId: string,
    @Req() req: Request,
  ) {
    return this.courses.cancelMuxUpload(actor, courseId, lessonId, this.requestId(req));
  }

  @Post('courses/:courseId/lessons/:lessonId/mux-refresh')
  @RequirePermissions('courses:write')
  refreshMuxStatus(
    @CurrentUser() actor: User,
    @Param('courseId', ParseUUIDPipe) courseId: string,
    @Param('lessonId', ParseUUIDPipe) lessonId: string,
    @Req() req: Request,
  ) {
    return this.courses.refreshMuxStatus(actor, courseId, lessonId, this.requestId(req));
  }

  @Post('courses/:courseId/lessons/:lessonId/mux-archive')
  @RequirePermissions('courses:write')
  @RequireRecentAuth({ requireConfirmationHeader: true })
  archiveMuxVideo(
    @CurrentUser() actor: User,
    @Param('courseId', ParseUUIDPipe) courseId: string,
    @Param('lessonId', ParseUUIDPipe) lessonId: string,
    @Body() dto: ArchiveLessonVideoDto,
    @Req() req: Request,
  ) {
    return this.courses.archiveMuxVideo(actor, courseId, lessonId, dto, this.requestId(req));
  }

  @Get('courses/:courseId/lessons/:lessonId/preview-media')
  @RequirePermissions('courses:read')
  previewMuxMedia(
    @Param('courseId', ParseUUIDPipe) courseId: string,
    @Param('lessonId', ParseUUIDPipe) lessonId: string,
  ) {
    return this.courses.previewMuxMedia(courseId, lessonId);
  }

  @Get('courses/:courseId/enrollments')
  @RequirePermissions('courses:read')
  listCourseEnrollments(
    @Param('courseId', ParseUUIDPipe) courseId: string,
    @Query() query: AdminPageQueryDto,
  ) {
    return this.courses.listCourseEnrollments(courseId, query);
  }

  @Post('courses/:courseId/enrollments')
  @RequirePermissions('courses:write')
  @RequireRecentAuth({ requireConfirmationHeader: true })
  grantCourseEnrollment(
    @CurrentUser() actor: User,
    @Param('courseId', ParseUUIDPipe) courseId: string,
    @Body() dto: AdminGrantEnrollmentDto,
    @Req() req: Request,
  ) {
    return this.courses.grantCourseEnrollment(actor, courseId, dto, this.requestId(req));
  }

  @Patch('enrollments/:enrollmentId')
  @RequirePermissions('courses:write')
  @RequireRecentAuth({ requireConfirmationHeader: true })
  updateEnrollmentStatus(
    @CurrentUser() actor: User,
    @Param('enrollmentId', ParseUUIDPipe) enrollmentId: string,
    @Body() dto: AdminUpdateEnrollmentStatusDto,
    @Req() req: Request,
  ) {
    return this.courses.updateEnrollmentStatus(actor, enrollmentId, dto, this.requestId(req));
  }

  // Phase 5: Consultations, Bookings, Live Classes, Enrollments, Payments
  @Get('consultations')
  @RequirePermissions('bookings:read')
  listConsultations() {
    return this.operations.listConsultationServices();
  }

  @Post('consultations')
  @RequirePermissions('bookings:write')
  createConsultation(
    @CurrentUser() actor: User,
    @Body() dto: AdminCreateConsultationDto,
    @Req() req: Request,
  ) {
    return this.operations.createConsultationService(actor, dto, this.requestId(req));
  }

  @Patch('consultations/:id')
  @RequirePermissions('bookings:write')
  updateConsultation(
    @CurrentUser() actor: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AdminUpdateConsultationDto,
    @Req() req: Request,
  ) {
    return this.operations.updateConsultationService(actor, id, dto, this.requestId(req));
  }

  @Get('bookings')
  @RequirePermissions('bookings:read')
  listBookings(@Query() query: AdminBookingsQueryDto) {
    return this.operations.listBookings(query);
  }

  @Get('bookings/:bookingId')
  @RequirePermissions('bookings:read')
  getBooking(@Param('bookingId', ParseUUIDPipe) bookingId: string) {
    return this.operations.getBookingDetail(bookingId);
  }

  @Post('bookings/:bookingId/reschedule')
  @RequirePermissions('bookings:write')
  rescheduleBooking(
    @CurrentUser() actor: User,
    @Param('bookingId', ParseUUIDPipe) bookingId: string,
    @Body() dto: AdminRescheduleBookingDto,
    @Req() req: Request,
  ) {
    return this.operations.rescheduleBooking(actor, bookingId, dto, this.requestId(req));
  }

  @Patch('bookings/:bookingId/status')
  @RequirePermissions('bookings:write')
  updateBookingStatus(
    @CurrentUser() actor: User,
    @Param('bookingId', ParseUUIDPipe) bookingId: string,
    @Body() dto: AdminUpdateBookingStatusDto,
    @Req() req: Request,
  ) {
    return this.operations.updateBookingStatus(actor, bookingId, dto, this.requestId(req));
  }

  @Post('bookings/:bookingId/zoom/create')
  @RequirePermissions('bookings:write')
  createBookingZoomMeeting(
    @CurrentUser() actor: User,
    @Param('bookingId', ParseUUIDPipe) bookingId: string,
    @Req() req: Request,
  ) {
    return this.operations.createZoomMeetingForBooking(actor, bookingId, this.requestId(req));
  }

  @Post('bookings/:bookingId/start')
  @RequirePermissions('live_sessions:host_start')
  startBookingMeeting(
    @CurrentUser() actor: User,
    @Param('bookingId', ParseUUIDPipe) bookingId: string,
    @Req() req: Request,
  ) {
    return this.operations.startBookingMeetingAsHost(actor, bookingId, this.requestId(req));
  }

  @Get('live-sessions')
  @RequirePermissions('live_sessions:read')
  listLiveSessions(@Query() query: AdminLiveSessionsQueryDto) {
    return this.operations.listLiveSessions(query);
  }

  @Get('live-sessions/:sessionId')
  @RequirePermissions('live_sessions:read')
  getLiveSessionDetail(@Param('sessionId', ParseUUIDPipe) sessionId: string) {
    return this.operations.getLiveSessionDetail(sessionId);
  }

  @Post('live-sessions')
  @RequirePermissions('live_sessions:write')
  createLiveSession(
    @CurrentUser() actor: User,
    @Body() dto: AdminCreateLiveSessionDto,
    @Req() req: Request,
  ) {
    return this.operations.createLiveSession(actor, dto, this.requestId(req));
  }

  @Patch('live-sessions/:sessionId')
  @RequirePermissions('live_sessions:write')
  updateLiveSession(
    @CurrentUser() actor: User,
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
    @Body() dto: AdminUpdateLiveSessionDto,
    @Req() req: Request,
  ) {
    return this.operations.updateLiveSession(actor, sessionId, dto, this.requestId(req));
  }

  @Post('live-sessions/:sessionId/cancel')
  @RequirePermissions('live_sessions:write')
  cancelLiveSession(
    @CurrentUser() actor: User,
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
    @Body() dto: AdminCancelLiveSessionDto,
    @Req() req: Request,
  ) {
    return this.operations.cancelLiveSession(actor, sessionId, dto, this.requestId(req));
  }

  @Post('live-sessions/:sessionId/zoom/create')
  @RequirePermissions('live_sessions:write')
  createLiveSessionZoomMeeting(
    @CurrentUser() actor: User,
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
    @Req() req: Request,
  ) {
    return this.operations.createZoomMeetingForSession(actor, sessionId, this.requestId(req));
  }

  @Post('live-sessions/:sessionId/zoom/sync')
  @RequirePermissions('live_sessions:write')
  syncLiveSessionZoomMeeting(
    @CurrentUser() actor: User,
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
    @Req() req: Request,
  ) {
    return this.operations.syncZoomMeetingForSession(actor, sessionId, this.requestId(req));
  }

  @Post('live-sessions/:sessionId/start')
  @RequirePermissions('live_sessions:host_start')
  startLiveSessionAsHost(
    @CurrentUser() actor: User,
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
    @Req() req: Request,
  ) {
    return this.operations.startLiveSessionAsHost(actor, sessionId, this.requestId(req));
  }

  @Put('live-sessions/:sessionId/participants')
  @RequirePermissions('live_sessions:write')
  configureLiveSessionParticipants(
    @CurrentUser() actor: User,
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
    @Body() dto: AdminConfigureParticipantsDto,
    @Req() req: Request,
  ) {
    return this.operations.configureLiveSessionParticipants(
      actor,
      sessionId,
      dto,
      this.requestId(req),
    );
  }

  @Get('zoom/meetings')
  @RequirePermissions('live_sessions:read')
  listZoomMeetings(@Query() query: AdminZoomMeetingsQueryDto) {
    return this.operations.listZoomMeetings(query);
  }

  @Get('enrollments')
  @RequirePermissions('courses:read')
  listEnrollments(@Query() query: AdminPageQueryDto) {
    return this.operations.listEnrollments(query);
  }

  @Get('payments')
  @RequirePermissions('payments:read')
  listPayments(@Query() query: AdminPaymentsQueryDto) {
    return this.operations.listPayments(query);
  }

  @Get('notifications/overview')
  @RequirePermissions('notifications:read')
  getNotificationsOverview() {
    return this.operations.getNotificationsOverview();
  }

  @Get('notifications/campaigns')
  @RequirePermissions('notifications:read')
  listNotificationCampaigns(@Query() query: AdminNotificationsQueryDto) {
    return this.notificationDispatcher.listAdminCampaigns(query);
  }

  @Get('notifications/campaigns/:campaignId')
  @RequirePermissions('notifications:read')
  getNotificationCampaignDetail(@Param('campaignId', ParseUUIDPipe) campaignId: string) {
    return this.notificationDispatcher.getCampaignDetail(campaignId);
  }

  @Post('notifications/preview')
  @RequirePermissions('notifications:read')
  previewNotificationCampaign(@Body() dto: AdminNotificationCampaignInputDto) {
    return this.notificationDispatcher.previewAdminCampaign(dto);
  }

  @Post('notifications/campaigns')
  @RequirePermissions('notifications:send')
  @RequireRecentAuth({ requireConfirmationHeader: true })
  sendNotificationCampaign(
    @CurrentUser() actor: User,
    @Body() dto: AdminNotificationCampaignInputDto,
    @Req() req: Request,
  ) {
    return this.notificationDispatcher.sendOrScheduleAdminCampaign(
      actor,
      dto,
      this.requestId(req),
    );
  }

  @Post('notifications/campaigns/:campaignId/cancel')
  @RequirePermissions('notifications:send')
  @RequireRecentAuth({ requireConfirmationHeader: true })
  cancelNotificationCampaign(
    @CurrentUser() actor: User,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
    @Req() req: Request,
  ) {
    return this.notificationDispatcher.cancelAdminCampaign(
      actor,
      campaignId,
      this.requestId(req),
    );
  }

  @Post('notifications/campaigns/:campaignId/retry')
  @RequirePermissions('notifications:send')
  @RequireRecentAuth({ requireConfirmationHeader: true })
  retryNotificationCampaign(
    @CurrentUser() actor: User,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
    @Req() req: Request,
  ) {
    return this.notificationDispatcher.retryAdminCampaign(
      actor,
      campaignId,
      this.requestId(req),
    );
  }

  // Phase 6: Smart Troubleshooting Center
  @Get('troubleshooting/diagnostics')
  @RequirePermissions('diagnostics:read')
  getDiagnostics() {
    return this.troubleshooting.getSystemDiagnostics();
  }

  @Get('troubleshooting/users')
  @RequirePermissions('diagnostics:read')
  diagnoseUser(@Query('query') query: string) {
    return this.troubleshooting.diagnoseUser(query ?? '');
  }

  @Get('troubleshooting/courses')
  @RequirePermissions('diagnostics:read')
  diagnoseCourses() {
    return this.troubleshooting.diagnoseCourses();
  }

  @Get('troubleshooting/bookings')
  @RequirePermissions('diagnostics:read')
  diagnoseBookings() {
    return this.troubleshooting.diagnoseBookings();
  }

  @Get('troubleshooting/mux')
  @RequirePermissions('diagnostics:read')
  diagnoseMux() {
    return this.troubleshooting.diagnoseMux();
  }

  @Get('troubleshooting/zoom')
  @RequirePermissions('diagnostics:read')
  diagnoseZoom() {
    return this.troubleshooting.diagnoseZoom();
  }

  @Get('troubleshooting/firebase')
  @RequirePermissions('diagnostics:read')
  diagnoseFirebase() {
    return this.troubleshooting.diagnoseFirebase();
  }

  @Get('troubleshooting/payments')
  @RequirePermissions('diagnostics:read')
  diagnosePayments() {
    return this.troubleshooting.diagnosePayments();
  }

  @Get('troubleshooting/actions')
  @RequirePermissions('diagnostics:read')
  listRepairActions() {
    return this.troubleshooting.listRepairActions();
  }

  @Post('troubleshooting/actions/:actionKey/preview')
  @RequirePermissions('diagnostics:read')
  previewRepairAction(
    @Param('actionKey') actionKey: string,
    @Body() dto: PreviewRepairActionDto,
  ) {
    return this.troubleshooting.previewRepairAction(actionKey, dto.targetId);
  }

  @Post('troubleshooting/actions/:actionKey/execute')
  @RequirePermissions('troubleshooting:repair')
  @RequireRecentAuth({ requireConfirmationHeader: true })
  executeRepairAction(
    @CurrentUser() actor: User,
    @Param('actionKey') actionKey: string,
    @Body() dto: ExecuteRepairActionDto,
    @Req() req: Request,
  ) {
    return this.troubleshooting.executeRepairAction(actor, actionKey, dto, this.requestId(req));
  }

  @Post('troubleshooting/operations/:operationId/rollback')
  @RequirePermissions('troubleshooting:repair')
  @RequireRecentAuth({ requireConfirmationHeader: true })
  rollbackRepairAction(
    @CurrentUser() actor: User,
    @Param('operationId', ParseUUIDPipe) operationId: string,
    @Req() req: Request,
  ) {
    return this.troubleshooting.rollbackOperation(actor, operationId, this.requestId(req));
  }

  // Phase 10: Immutable Audit Logs
  @Get('audit-logs')
  @RequirePermissions('audit_logs:read')
  listAuditLogs(@Query() query: AdminAuditLogsQueryDto) {
    return this.audit.list(query);
  }
}
