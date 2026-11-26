import { ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service.js';
import { normalizePhone } from '../utils/phone.js';
import { OtpService } from './otp.service.js';
import { SessionService } from './session.service.js';
import type { RequestOtpDto } from '../dto/request-otp.dto.js';
import type { VerifyOtpDto } from '../dto/verify-otp.dto.js';
import type { UserRole, UserStatus } from '../../generated/prisma/client.js';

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

  async requestOtp(dto: RequestOtpDto) {
    const phone = normalizePhone(dto.phone);
    return this.otpService.createChallenge(phone, {
      signUp: dto.signUp,
      name: dto.name,
      email: dto.email,
    });
  }

  async verifyOtp(dto: VerifyOtpDto): Promise<AuthResponse> {
    const result = await this.otpService.verifyChallenge(dto.challengeId, dto.code);

    let user = await this.database.user.findUnique({
      where: { phone: result.phone },
      include: { profile: true },
    });

    if (user && user.status !== 'ACTIVE') throw new ForbiddenException();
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
}
