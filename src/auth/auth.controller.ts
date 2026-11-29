import { Controller, Post, Body, Get, Delete, Param, Req, UseGuards, HttpCode, HttpStatus } from '@nestjs/common';
import { AuthService } from './services/auth.service.js';
import { RequestOtpDto } from './dto/request-otp.dto.js';
import { VerifyOtpDto } from './dto/verify-otp.dto.js';
import { AuthGuard, type AuthenticatedRequest } from './guards/auth.guard.js';
import { CurrentUser, CurrentToken } from './decorators/current-user.decorator.js';
import type { User, UserProfile } from '../generated/prisma/client.js';

@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Post('request-otp')
  @HttpCode(HttpStatus.OK)
  async requestOtp(@Body() dto: RequestOtpDto) {
    return this.authService.requestOtp(dto);
  }

  @Post('verify-otp')
  @HttpCode(HttpStatus.OK)
  async verifyOtp(@Body() dto: VerifyOtpDto) {
    return this.authService.verifyOtp(dto);
  }

  @Get('session')
  @UseGuards(AuthGuard)
  async validateCurrentSession(@Req() request: AuthenticatedRequest) {
    return {
      valid: true,
      userId: request.user.id,
      sessionId: request.session.id,
      expiresAt: request.session.expiresAt,
      createdAt: request.session.createdAt,
      lastReverifiedAt: request.session.lastReverifiedAt ?? request.session.createdAt,
      role: request.user.role,
    };
  }

  @Get('me')
  @UseGuards(AuthGuard)
  async getMe(@CurrentUser() user: User & { profile: UserProfile | null }) {
    return this.authService.getMe(user);
  }

  @Post('step-up/request-otp')
  @UseGuards(AuthGuard)
  @HttpCode(HttpStatus.OK)
  async requestStepUpOtp(@CurrentUser() user: User & { profile: UserProfile | null }) {
    return this.authService.requestStepUpOtp(user);
  }

  @Post('step-up/verify-otp')
  @UseGuards(AuthGuard)
  @HttpCode(HttpStatus.OK)
  async verifyStepUpOtp(
    @CurrentUser() user: User & { profile: UserProfile | null },
    @Req() request: AuthenticatedRequest,
    @Body() dto: VerifyOtpDto,
  ) {
    return this.authService.verifyStepUpOtp(user, request.session.id, dto);
  }

  @Post('logout')
  @UseGuards(AuthGuard)
  @HttpCode(HttpStatus.OK)
  async logout(@CurrentToken() token: string) {
    await this.authService.logout(token);
    return { success: true, message: 'Logged out successfully' };
  }

  @Get('sessions')
  @UseGuards(AuthGuard)
  async getSessions(@CurrentUser() user: User & { profile: UserProfile | null }) {
    const sessions = await this.authService.listSessions(user.id);
    return { sessions };
  }

  @Delete('sessions/:id')
  @UseGuards(AuthGuard)
  async revokeSession(
    @CurrentUser() user: User & { profile: UserProfile | null },
    @Param('id') sessionId: string,
  ) {
    const revoked = await this.authService.revokeSession(user.id, sessionId);
    return { success: revoked };
  }
}
