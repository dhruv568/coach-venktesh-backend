import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PrismaService } from '../../database/prisma.service.js';
import { PERMISSIONS_KEY } from '../decorators/permissions.decorator.js';
import { ROLE_PERMISSION_CEILING, type AdminPermission } from '../permissions.js';
import type { AuthenticatedRequest } from './auth.guard.js';

@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly database: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const required = this.reflector.getAllAndOverride<AdminPermission[]>(PERMISSIONS_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!required || required.length === 0) {
      return true;
    }

    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const user = request.user;
    if (!user || user.status !== 'ACTIVE') {
      throw new ForbiddenException('Insufficient permissions');
    }

    const ceiling = ROLE_PERMISSION_CEILING[user.role];
    if (!ceiling || ceiling.size === 0) {
      throw new ForbiddenException('Insufficient permissions');
    }

    for (const permission of required) {
      if (!ceiling.has(permission)) {
        throw new ForbiddenException('Insufficient permissions');
      }
    }

    // Also consult database-backed role_permissions when available; ceiling still bounds it.
    if (typeof this.database.rolePermission?.findMany === 'function') {
      const grants = await this.database.rolePermission.findMany({
        where: { role: user.role },
        select: { permission: true },
      });
      if (grants.length > 0) {
        const dbSet = new Set(grants.map((g) => g.permission));
        for (const permission of required) {
          if (!dbSet.has(permission)) {
            throw new ForbiddenException('Insufficient permissions');
          }
        }
      }
    }

    return true;
  }
}
