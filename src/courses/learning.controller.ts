import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Put, Query, UseGuards } from '@nestjs/common';
import { AuthGuard } from '../auth/guards/auth.guard.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import type { User } from '../generated/prisma/client.js';
import { LearningService } from './learning.service.js';
import { MediaAccessService } from './media-access.service.js';
import { EmptyEnrollmentBodyPipe, PageQuery, PositionDto, VersionDto } from './course.dto.js';
import { FeatureFlagGuard, RequireFeature } from '../remote-config/feature-flag.guard.js';
@Controller()
@UseGuards(AuthGuard, FeatureFlagGuard)
@RequireFeature('courses_enabled')
export class LearningController {
  constructor(private readonly learning: LearningService, private readonly media: MediaAccessService) {}
  @Post('courses/:courseId/enrollments') enroll(@CurrentUser() user: User, @Param('courseId', ParseUUIDPipe) id: string, @Body(new EmptyEnrollmentBodyPipe()) _body: unknown) { return this.learning.enrollFree(user.id, id); }
  @Get('me/courses') courses(@CurrentUser() user: User, @Query() query: PageQuery) { return this.learning.myCourses(user.id, query); }
  @Get('me/courses/:courseId/enrollment') enrollment(@CurrentUser() user: User, @Param('courseId', ParseUUIDPipe) id: string) { return this.learning.enrollment(user.id, id); }
  @Get('me/courses/:courseId/progress') progress(@CurrentUser() user: User, @Param('courseId', ParseUUIDPipe) id: string) { return this.learning.courseProgress(user.id, id); }
  @Get('me/courses/:courseId/lessons/:lessonId/progress') position(@CurrentUser() user: User, @Param('courseId', ParseUUIDPipe) id: string, @Param('lessonId', ParseUUIDPipe) lesson: string) { return this.learning.position(user.id, id, lesson); }
  @Put('me/courses/:courseId/lessons/:lessonId/progress') save(@CurrentUser() user: User, @Param('courseId', ParseUUIDPipe) id: string, @Param('lessonId', ParseUUIDPipe) lesson: string, @Body() dto: PositionDto) { return this.learning.saveProgress(user.id, id, lesson, dto, false); }
  @Put('me/courses/:courseId/lessons/:lessonId/completion') complete(@CurrentUser() user: User, @Param('courseId', ParseUUIDPipe) id: string, @Param('lessonId', ParseUUIDPipe) lesson: string, @Body() dto: VersionDto) { return this.learning.saveProgress(user.id, id, lesson, dto, true); }
  @Get('courses/:courseId/lessons/:lessonId/media-access') access(@CurrentUser() user: User, @Param('courseId', ParseUUIDPipe) id: string, @Param('lessonId', ParseUUIDPipe) lesson: string) { return this.media.access(user.id, id, lesson); }
}
