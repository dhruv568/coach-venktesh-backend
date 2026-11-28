import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { RECENT_AUTH_KEY, type RecentAuthOptions } from '../decorators/recent-auth.decorator.js';
import type { AuthenticatedRequest } from './auth.guard.js';

@Injectable()
export class RecentAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly config: ConfigService,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const options = this.reflector.getAllAndOverride<RecentAuthOptions | undefined>(
      RECENT_AUTH_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (!options) {
      return true;
    }

    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const session = request.session;
    if (!session) {
      throw new ForbiddenException({
        code: 'RECENT_AUTH_REQUIRED',
        message: 'Recent OTP verification is required for this sensitive operation.',
      });
    }

    const rawWindow = this.config.get<string>('ADMIN_RECENT_AUTH_MINUTES') ?? '15';
    const windowMinutes = /^\d+$/.test(rawWindow) ? Math.max(1, Math.min(120, Number(rawWindow))) : 15;
    const referenceInstant = session.lastReverifiedAt ?? session.createdAt;
    const ageMs = Date.now() - new Date(referenceInstant).getTime();

    if (ageMs > windowMinutes * 60 * 1000) {
      throw new ForbiddenException({
        code: 'RECENT_AUTH_REQUIRED',
        message: 'Recent OTP verification is required for this sensitive operation.',
      });
    }

    if (options.requireConfirmationHeader) {
      const confirmHeader = request.headers['x-admin-confirm'];
      if (confirmHeader !== 'true') {
        throw new ForbiddenException({
          code: 'CONFIRMATION_REQUIRED',
          message: 'Explicit confirmation is required for this sensitive operation.',
        });
      }
    }

    return true;
  }
}
