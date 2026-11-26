import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service.js';
import type { UpdateProfileDto } from './dto/update-profile.dto.js';

@Injectable()
export class ProfileService {
  constructor(private readonly database: PrismaService) {}

  async getProfile(userId: string) {
    const user = await this.database.user.findUnique({
      where: { id: userId },
      include: { profile: true },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    return {
      userId: user.id,
      phone: user.phone,
      role: user.role,
      status: user.status,
      profile: user.profile
        ? {
            id: user.profile.id,
            name: user.profile.name,
            email: user.profile.email,
            notificationsEnabled: user.profile.notificationsEnabled,
            bio: user.profile.bio,
            avatarUrl: user.profile.avatarUrl,
            updatedAt: user.profile.updatedAt,
          }
        : null,
    };
  }

  async updateProfile(userId: string, dto: UpdateProfileDto) {
    const user = await this.database.user.findUnique({
      where: { id: userId },
      include: { profile: true },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const data: {
      name?: string;
      email?: string | null;
      notificationsEnabled?: boolean;
      bio?: string | null;
      avatarUrl?: string | null;
    } = {};

    if (dto.name !== undefined) data.name = dto.name.trim();
    if (dto.email !== undefined) data.email = dto.email.trim() || null;
    if (dto.notificationsEnabled !== undefined) data.notificationsEnabled = dto.notificationsEnabled;
    if (dto.bio !== undefined) data.bio = dto.bio.trim() || null;
    if (dto.avatarUrl !== undefined) data.avatarUrl = dto.avatarUrl.trim() || null;

    const profile = await this.database.userProfile.upsert({
      where: { userId },
      create: {
        userId,
        name: data.name ?? 'Guest',
        email: data.email ?? null,
        notificationsEnabled: data.notificationsEnabled ?? false,
        bio: data.bio ?? null,
        avatarUrl: data.avatarUrl ?? null,
      },
      update: data,
    });

    return {
      userId: user.id,
      phone: user.phone,
      role: user.role,
      status: user.status,
      profile: {
        id: profile.id,
        name: profile.name,
        email: profile.email,
        notificationsEnabled: profile.notificationsEnabled,
        bio: profile.bio,
        avatarUrl: profile.avatarUrl,
        updatedAt: profile.updatedAt,
      },
    };
  }
}
