import { ForbiddenException, HttpException, Injectable, UnauthorizedException } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service.js';
import { normalizePhone } from '../utils/phone.js';
import { hashPhoneForLookup, maskPhone, ROLE_PERMISSION_CEILING, type AdminPermission } from '../permissions.js';
import { OtpService } from './otp.service.js';
import { SessionService } from './session.service.js';
import type { RequestOtpDto } from '../dto/request-otp.dto.js';
import type { VerifyOtpDto } from '../dto/verify-otp.dto.js';
import type { User, UserProfile, UserRole, UserStatus } from '../../generated/prisma/client.js';

export interface AuthResponse {
  token: string;
  user: {
    id: string;
    phone: string;
    role: UserRole;
    status: UserStatus;
  };
  profile: {
    id: string;
    name: string;
    email: string | null;
    notificationsEnabled: boolean;
    bio: string | null;
    avatarUrl: string | null;
  };
}

@Injectable()
export class AuthService {
  constructor(
    private readonly database: PrismaService,
    private readonly otpService: OtpService,
    private readonly sessionService: SessionService,
  ) {}

  private async recordAuthFailure(phone: string, reason: string, userId?: string): Promise<void> {
    if (typeof this.database.authFailureLog?.create !== 'function') return;
    try {
      await this.database.authFailureLog.create({
        data: {
          userId: userId ?? null,
          phoneMasked: maskPhone(phone),
          phoneHash: hashPhoneForLookup(phone),
          reason,
        },
      });
    } catch {
      // Never block auth response on auxiliary failure telemetry.
    }
  }

  async requestOtp(dto: RequestOtpDto) {
    const phone = normalizePhone(dto.phone);
    try {
      return await this.otpService.createChallenge(phone, {
        signUp: dto.signUp,
        name: dto.name,
        email: dto.email,
      });
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() === 429) {
        await this.recordAuthFailure(phone, 'OTP_RATE_LIMITED');
      }
      throw error;
    }
  }

  async verifyOtp(dto: VerifyOtpDto): Promise<AuthResponse> {
    let result;
    try {
      result = await this.otpService.verifyChallenge(dto.challengeId, dto.code);
    } catch (error) {
      const challenge = typeof this.database.otpChallenge?.findUnique === 'function'
        ? await this.database.otpChallenge.findUnique({ where: { id: dto.challengeId }, select: { phone: true } }).catch(() => null)
        : null;
      if (challenge?.phone) {
        const status = error instanceof HttpException ? error.getStatus() : 500;
        const msg = error instanceof Error ? error.message : 'OTP_FAILED';
        const reason =
          status === 429
            ? 'OTP_RATE_LIMITED'
            : status >= 500
              ? 'OTP_SERVICE_UNAVAILABLE'
              : msg.includes('expired')
                ? 'OTP_EXPIRED'
                : msg.includes('Maximum')
                  ? 'OTP_MAX_ATTEMPTS'
                  : 'INVALID_OTP';
        await this.recordAuthFailure(challenge.phone, reason);
      }
      throw error;
    }

    let user = await this.database.user.findUnique({
      where: { phone: result.phone },
      include: { profile: true },
    });

    if (user && user.status !== 'ACTIVE') {
      await this.recordAuthFailure(result.phone, `USER_${user.status}`, user.id);
      throw new ForbiddenException();
    }
    if (!user) {
      user = await this.database.user.create({
        data: {
          phone: result.phone,
          role: 'USER',
          status: 'ACTIVE',
          profile: {
            create: {
              name: result.metadata?.name?.trim() || 'Guest',
              email: result.metadata?.email?.trim() || null,
              notificationsEnabled: false,
            },
          },
        },
        include: { profile: true },
      });
    } else if (!user.profile) {
      const profile = await this.database.userProfile.create({
        data: {
          userId: user.id,
          name: result.metadata?.name?.trim() || 'Guest',
          email: result.metadata?.email?.trim() || null,
          notificationsEnabled: false,
        },
      });
      user = { ...user, profile };
    }

    const { token } = await this.sessionService.createSession(user.id);

    return {
      token,
      user: {
        id: user.id,
        phone: user.phone,
        role: user.role,
        status: user.status,
      },
      profile: {
        id: user.profile!.id,
        name: user.profile!.name,
        email: user.profile!.email,
        notificationsEnabled: user.profile!.notificationsEnabled,
        bio: user.profile!.bio,
        avatarUrl: user.profile!.avatarUrl,
      },
    };
  }

  async logout(rawToken: string): Promise<boolean> {
    return this.sessionService.revokeSessionByToken(rawToken);
  }

  async listSessions(userId: string) {
    return this.sessionService.listUserSessions(userId);
  }

  async revokeSession(userId: string, sessionId: string): Promise<boolean> {
    return this.sessionService.revokeSession(sessionId, userId);
  }

  async getPermissionsForRole(role: UserRole): Promise<AdminPermission[]> {
    const ceiling = ROLE_PERMISSION_CEILING[role];
    if (!ceiling || ceiling.size === 0) return [];
    if (typeof this.database.rolePermission?.findMany === 'function') {
      const grants = await this.database.rolePermission.findMany({
        where: { role },
        select: { permission: true },
      });
      if (grants.length > 0) {
        return grants
          .map((g) => g.permission as AdminPermission)
          .filter((p) => ceiling.has(p));
      }
    }
    return Array.from(ceiling);
  }

  async getMe(user: User & { profile: UserProfile | null }) {
    const permissions = await this.getPermissionsForRole(user.role);
    return {
      user: {
        id: user.id,
        phone: user.phone,
        role: user.role,
        status: user.status,
      },
      permissions,
      profile: user.profile
        ? {
            id: user.profile.id,
            name: user.profile.name,
            email: user.profile.email,
            notificationsEnabled: user.profile.notificationsEnabled,
            bio: user.profile.bio,
            avatarUrl: user.profile.avatarUrl,
          }
        : null,
    };
  }

  async requestStepUpOtp(user: User) {
    if (user.role !== 'ADMIN' && user.role !== 'SUPER_ADMIN') {
      throw new ForbiddenException('Administrative privileges required');
    }
    return this.otpService.createChallenge(user.phone, { signUp: false });
  }

  async verifyStepUpOtp(user: User, sessionId: string, dto: VerifyOtpDto) {
    if (user.role !== 'ADMIN' && user.role !== 'SUPER_ADMIN') {
      throw new ForbiddenException('Administrative privileges required');
    }
    const verified = await this.otpService.verifyChallenge(dto.challengeId, dto.code);
    if (verified.phone !== user.phone) {
      await this.recordAuthFailure(user.phone, 'STEP_UP_PHONE_MISMATCH', user.id);
      throw new UnauthorizedException('Verification phone mismatch');
    }
    const updatedSession = await this.sessionService.markSessionReverified(sessionId);
    return {
      reverified: true,
      lastReverifiedAt: updatedSession.lastReverifiedAt ?? updatedSession.createdAt,
    };
  }
}
