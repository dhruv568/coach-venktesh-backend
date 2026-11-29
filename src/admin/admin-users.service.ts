import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Prisma, User } from '../generated/prisma/client.js';
import { PrismaService } from '../database/prisma.service.js';
import { SessionService } from '../auth/services/session.service.js';
import {
  ADMIN_PERMISSIONS,
  hashPhoneForLookup,
  maskEmail,
  maskPhone,
  ROLE_PERMISSION_CEILING,
} from '../auth/permissions.js';
import { AuditService } from './audit.service.js';
import type {
  AdminAuthFailuresQueryDto,
  AdminUsersQueryDto,
  UpdateUserRoleDto,
  UpdateUserStatusDto,
} from './admin.dto.js';

@Injectable()
export class AdminUsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
  ) {}

  async listUsers(query: AdminUsersQueryDto) {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 20;
    const now = new Date();

    const where: Prisma.UserWhereInput = {
      ...(query.role ? { role: query.role } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.search
        ? {
            OR: [
              { phone: { contains: query.search, mode: 'insensitive' } },
              { profile: { is: { name: { contains: query.search, mode: 'insensitive' } } } },
              { profile: { is: { email: { contains: query.search, mode: 'insensitive' } } } },
            ],
          }
        : {}),
    };

    const [users, total] = await Promise.all([
      this.prisma.user.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: {
          id: true,
          phone: true,
          role: true,
          status: true,
          createdAt: true,
          profile: {
            select: { name: true, email: true, notificationsEnabled: true },
          },
          _count: {
            select: {
              enrollments: { where: { enrollmentStatus: 'ACTIVE' } },
              bookings: true,
              sessions: { where: { revokedAt: null, expiresAt: { gt: now } } },
            },
          },
        },
      }),
      this.prisma.user.count({ where }),
    ]);

    return {
      items: users.map((u) => ({
        id: u.id,
        phoneMasked: maskPhone(u.phone),
        role: u.role,
        status: u.status,
        name: u.profile?.name ?? 'Guest',
        emailMasked: maskEmail(u.profile?.email),
        activeEnrollmentCount: u._count.enrollments,
        bookingCount: u._count.bookings,
        activeSessionCount: u._count.sessions,
        createdAt: u.createdAt,
      })),
      total,
      page,
      pageSize,
    };
  }

  async getUserDetail(userId: string) {
    const now = new Date();
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        phone: true,
        role: true,
        status: true,
        createdAt: true,
        updatedAt: true,
        profile: {
          select: {
            id: true,
            name: true,
            email: true,
            notificationsEnabled: true,
            bio: true,
          },
        },
        enrollments: {
          orderBy: { enrolledAt: 'desc' },
          take: 50,
          select: {
            id: true,
            courseId: true,
            enrollmentStatus: true,
            accessSource: true,
            enrolledAt: true,
            course: { select: { id: true, title: true, publicationStatus: true } },
          },
        },
        bookings: {
          orderBy: { startAt: 'desc' },
          take: 50,
          select: {
            id: true,
            startAt: true,
            endAt: true,
            status: true,
            paymentStatus: true,
            priceMinorSnapshot: true,
            currency: true,
            service: { select: { id: true, title: true } },
          },
        },
        sessions: {
          where: { revokedAt: null, expiresAt: { gt: now } },
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            createdAt: true,
            expiresAt: true,
            lastReverifiedAt: true,
          },
        },
      },
    });

    if (!user) throw new NotFoundException('User not found');

    const phoneHash = hashPhoneForLookup(user.phone);
    const [authFailures, latestChallenge, hourlyOtpRequests] = await Promise.all([
      this.prisma.authFailureLog.findMany({
        where: { OR: [{ userId: user.id }, { phoneHash }] },
        orderBy: { createdAt: 'desc' },
        take: 20,
        select: {
          id: true,
          phoneMasked: true,
          reason: true,
          requestId: true,
          createdAt: true,
        },
      }),
      this.prisma.otpChallenge.findFirst({
        where: { phone: user.phone },
        orderBy: { createdAt: 'desc' },
        select: { resendAt: true, expiresAt: true, attempts: true, maxAttempts: true, consumedAt: true, createdAt: true },
      }),
      this.prisma.otpChallenge.count({
        where: { phone: user.phone, createdAt: { gt: new Date(now.getTime() - 3600_000) } },
      }),
    ]);

    return {
      id: user.id,
      phoneMasked: maskPhone(user.phone),
      role: user.role,
      status: user.status,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
      profile: user.profile
        ? {
            id: user.profile.id,
            name: user.profile.name,
            emailMasked: maskEmail(user.profile.email),
            notificationsEnabled: user.profile.notificationsEnabled,
            bio: user.profile.bio,
          }
        : null,
      enrollments: user.enrollments,
      bookings: user.bookings,
      activeSessions: user.sessions,
      authFailures,
      otpCooldown: {
        isInCooldown: Boolean(latestChallenge && latestChallenge.resendAt > now),
        resendAvailableAt: latestChallenge?.resendAt ?? null,
        hourlyRequestCount: hourlyOtpRequests,
        hourlyLimit: 5,
      },
    };
  }

  async updateUserStatus(
    actor: User,
    targetUserId: string,
    dto: UpdateUserStatusDto,
    requestId: string,
  ) {
    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('admin_super_admin_guard'))`;
      const target = await tx.user.findUnique({ where: { id: targetUserId } });
      if (!target) throw new NotFoundException('User not found');

      if (target.role === 'SUPER_ADMIN' && dto.status !== 'ACTIVE') {
        const activeSuperAdmins = await tx.user.count({
          where: { role: 'SUPER_ADMIN', status: 'ACTIVE' },
        });
        if (activeSuperAdmins <= 1) {
          throw new ConflictException(
            'Cannot suspend or deactivate the last active Super Admin account',
          );
        }
      }

      if (target.id === actor.id && dto.status !== 'ACTIVE') {
        throw new BadRequestException('Cannot suspend or deactivate your own active session');
      }

      const updated = await tx.user.update({
        where: { id: targetUserId },
        data: { status: dto.status },
      });

      let revokedSessionCount = 0;
      if (dto.status !== 'ACTIVE') {
        revokedSessionCount = await this.sessions.revokeAllUserSessions(
          targetUserId,
          'REVOKED',
          tx,
        );
      }

      await this.audit.record(
        {
          actorUserId: actor.id,
          actorRole: actor.role,
          actionType: dto.status === 'ACTIVE' ? 'USER_REACTIVATE' : 'USER_SUSPEND',
          targetResource: 'user',
          targetId: targetUserId,
          previousValues: { status: target.status },
          updatedValues: { status: updated.status, reason: dto.reason ?? null, revokedSessionCount },
          result: 'SUCCESS',
          requestId,
        },
        tx,
      );

      return {
        id: updated.id,
        status: updated.status,
        revokedSessionCount,
      };
    });
    if (result.revokedSessionCount > 0) {
      this.sessions.notifyRevocation({ userId: targetUserId, reason: 'REVOKED' });
    }
    return result;
  }

  async revokeUserSessions(actor: User, targetUserId: string, requestId: string) {
    const target = await this.prisma.user.findUnique({ where: { id: targetUserId } });
    if (!target) throw new NotFoundException('User not found');

    const revokedCount = await this.sessions.revokeAllUserSessions(targetUserId, 'REVOKED');
    await this.audit.record({
      actorUserId: actor.id,
      actorRole: actor.role,
      actionType: 'USER_REVOKE_SESSIONS',
      targetResource: 'user',
      targetId: targetUserId,
      updatedValues: { revokedCount },
      result: 'SUCCESS',
      requestId,
    });

    return { userId: targetUserId, revokedCount };
  }

  async updateUserRole(
    actor: User,
    targetUserId: string,
    dto: UpdateUserRoleDto,
    requestId: string,
  ) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('admin_super_admin_guard'))`;
      const target = await tx.user.findUnique({ where: { id: targetUserId } });
      if (!target) throw new NotFoundException('User not found');

      if (target.role === 'SUPER_ADMIN' && dto.role !== 'SUPER_ADMIN') {
        const activeSuperAdmins = await tx.user.count({
          where: { role: 'SUPER_ADMIN', status: 'ACTIVE' },
        });
        if (activeSuperAdmins <= 1) {
          throw new ConflictException(
            'Cannot demote the last active Super Admin account',
          );
        }
      }

      const updated = await tx.user.update({
        where: { id: targetUserId },
        data: { role: dto.role },
      });

      await this.audit.record(
        {
          actorUserId: actor.id,
          actorRole: actor.role,
          actionType: 'USER_ROLE_UPDATE',
          targetResource: 'user',
          targetId: targetUserId,
          previousValues: { role: target.role },
          updatedValues: { role: updated.role, reason: dto.reason ?? null },
          result: 'SUCCESS',
          requestId,
        },
        tx,
      );

      return { id: updated.id, role: updated.role, status: updated.status };
    });
  }

  async listAuthFailures(query: AdminAuthFailuresQueryDto) {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 20;
    const where: Prisma.AuthFailureLogWhereInput = query.userId
      ? { userId: query.userId }
      : {};

    const [items, total] = await Promise.all([
      this.prisma.authFailureLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: {
          id: true,
          userId: true,
          phoneMasked: true,
          reason: true,
          requestId: true,
          createdAt: true,
        },
      }),
      this.prisma.authFailureLog.count({ where }),
    ]);

    return { items, total, page, pageSize };
  }

  async getRolePermissionsMatrix() {
    const dbRows =
      typeof this.prisma.rolePermission?.findMany === 'function'
        ? await this.prisma.rolePermission.findMany({
            select: { role: true, permission: true },
          })
        : [];
    const dbByRole = new Map<string, Set<string>>();
    for (const row of dbRows) {
      const set = dbByRole.get(row.role) ?? new Set<string>();
      set.add(row.permission);
      dbByRole.set(row.role, set);
    }

    const descriptions: Record<'USER' | 'ADMIN' | 'SUPER_ADMIN', string> = {
      USER: 'Standard learner and consultation client account. No administrative privileges.',
      ADMIN: 'Operations administrator bounded by the least-privilege server ceiling.',
      SUPER_ADMIN: 'Full platform governance, role assignment, audit trail, and configuration publishing.',
    };

    const roles = (['USER', 'ADMIN', 'SUPER_ADMIN'] as const).map((role) => {
      const ceiling = Array.from(ROLE_PERMISSION_CEILING[role]);
      const granted = dbByRole.get(role);
      const effectivePermissions =
        granted && granted.size > 0
          ? ceiling.filter((p) => granted.has(p))
          : ceiling;
      return {
        role,
        description: descriptions[role],
        ceilingPermissions: ceiling,
        effectivePermissions,
      };
    });

    return {
      allPermissions: [...ADMIN_PERMISSIONS],
      roles,
    };
  }
}
