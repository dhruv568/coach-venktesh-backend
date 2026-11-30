import { CommerceModule } from './commerce/commerce.module.js';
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
import { RemoteConfigModule } from './remote-config/remote-config.module.js';
import { AdminModule } from './admin/admin.module.js';
import { MuxModule } from './mux/mux.module.js';
import { ZoomModule } from './zoom/zoom.module.js';
import { NotificationsModule } from './notifications/notifications.module.js';
import { ChatModule } from './chat/chat.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      ignoreEnvFile: process.env['NODE_ENV'] === 'test' || process.env['NODE_ENV'] === 'production',
      validate: validateEnvironment,
    }),
    NotificationsModule,
    ChatModule,
    MuxModule,
    ZoomModule,
    RemoteConfigModule,
    CommerceModule, PaymentsModule, CoursesModule,
    BookingsModule,
    LiveModule,
    ScheduleModule,
    HealthModule,
    AuthModule,
    ProfileModule,
    AdminModule,
  ],
})
export class AppModule {}


