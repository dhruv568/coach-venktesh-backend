import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { BookingsModule } from '../bookings/bookings.module.js';
import { CoursesModule } from '../courses/courses.module.js';
import { DatabaseModule } from '../database/database.module.js';
import { IntegrationsHealthService } from './integrations-health.service.js';
import { AdminDashboardService } from './admin-dashboard.service.js';
import { AdminUsersService } from './admin-users.service.js';
import { AdminCoursesService } from './admin-courses.service.js';
import { AdminOperationsService } from './admin-operations.service.js';
import { TroubleshootingService } from './troubleshooting.service.js';
import { AdminController } from './admin.controller.js';

@Module({
  imports: [DatabaseModule, AuthModule, CoursesModule, BookingsModule],
  controllers: [AdminController],
  providers: [
    IntegrationsHealthService,
    AdminDashboardService,
    AdminUsersService,
    AdminCoursesService,
    AdminOperationsService,
    TroubleshootingService,
  ],
})
export class AdminModule {}
