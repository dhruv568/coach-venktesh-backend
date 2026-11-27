import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { SessionService } from '../services/session.service.js';
import type { User, UserProfile, Session } from '../../generated/prisma/client.js';

export interface AuthenticatedRequest extends Request {
  user: User & { profile: UserProfile | null };
  session: Session;
  token: string;
}

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private readonly sessionService: SessionService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const authHeader = request.headers.authorization;

    if (!authHeader || typeof authHeader !== 'string') {
      throw new UnauthorizedException('Missing authorization header');
    }

    const parts = authHeader.split(' ');
    if (parts.length !== 2 || parts[0]?.toLowerCase() !== 'bearer') {
      throw new UnauthorizedException('Invalid authorization format. Use Bearer <token>');
    }

    const token = parts[1]!;
    const validated = await this.sessionService.validateSessionStatus(token);
    if (!validated.valid) {
      switch (validated.reason) {
        case 'SESSION_REPLACED':
          throw new UnauthorizedException({
            code: 'SESSION_REPLACED',
            message: 'Your account has been signed in on another device.',
          });
        case 'SESSION_LOGGED_OUT':
          throw new UnauthorizedException({
            code: 'SESSION_LOGGED_OUT',
            message: 'Your session has been logged out.',
          });
        case 'SESSION_EXPIRED':
          throw new UnauthorizedException({
            code: 'SESSION_EXPIRED',
            message: 'Your session has expired.',
          });
        case 'SESSION_REVOKED':
          throw new UnauthorizedException({
            code: 'SESSION_REVOKED',
            message: 'Your session has been revoked.',
          });
        default:
          throw new UnauthorizedException({
            code: 'UNAUTHORIZED',
            message: 'Session is invalid, expired, or revoked',
          });
      }
    }

    request.user = validated.user;
    request.session = validated.session;
    request.token = token;
    return true;
  }
}
