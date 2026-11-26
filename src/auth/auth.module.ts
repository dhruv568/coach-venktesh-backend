import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import { OtpService } from './services/otp.service.js';
import { SessionService } from './services/session.service.js';
import { AuthService } from './services/auth.service.js';
import { AuthController } from './auth.controller.js';
import { AuthGuard } from './guards/auth.guard.js';
import { RolesGuard } from './guards/roles.guard.js';

@Module({
  imports: [DatabaseModule],
  controllers: [AuthController],
  providers: [OtpService, SessionService, AuthService, AuthGuard, RolesGuard],
  exports: [AuthService, SessionService, AuthGuard, RolesGuard],
})
export class AuthModule {}
