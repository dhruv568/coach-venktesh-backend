import { PaymentsModule } from './payments/payments.module.js';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { validateEnvironment } from './config/environment.js';
import { HealthModule } from './health/health.module.js';
import { AuthModule } from './auth/auth.module.js';
import { ProfileModule } from './profile/profile.module.js';
import { CoursesModule } from './courses/courses.module.js';
import { BookingsModule } from './bookings/bookings.module.js';
import { LiveModule } from './live/live.module.js';
import { ScheduleModule } from './schedule/schedule.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      ignoreEnvFile: process.env['NODE_ENV'] === 'test' || process.env['NODE_ENV'] === 'production',
      validate: validateEnvironment,
    }),
    PaymentsModule, CoursesModule,
    BookingsModule,
    LiveModule,
    ScheduleModule,
    HealthModule,
    AuthModule,
    ProfileModule,
  ],
})
export class AppModule {}


