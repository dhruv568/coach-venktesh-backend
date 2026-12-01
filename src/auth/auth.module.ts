import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import { OTP_HTTP_TRANSPORT, OtpService } from './services/otp.service.js';
import { SessionService } from './services/session.service.js';
import { AuthService } from './services/auth.service.js';
import { AuthController } from './auth.controller.js';
import { AuthGuard } from './guards/auth.guard.js';
import { RolesGuard } from './guards/roles.guard.js';
import { PermissionsGuard } from './guards/permissions.guard.js';
import { RecentAuthGuard } from './guards/recent-auth.guard.js';

@Module({
  imports: [DatabaseModule],
  controllers: [AuthController],
  providers: [
    OtpService,
    { provide: OTP_HTTP_TRANSPORT, useValue: undefined },
    SessionService,
    AuthService,
    AuthGuard,
    RolesGuard,
    PermissionsGuard,
    RecentAuthGuard,
  ],
  exports: [AuthService, SessionService, AuthGuard, RolesGuard, PermissionsGuard, RecentAuthGuard],
})
export class AuthModule {}
