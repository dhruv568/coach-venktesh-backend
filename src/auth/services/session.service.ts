import { randomBytes, createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { Subject } from 'rxjs';
import { PrismaService } from '../../database/prisma.service.js';
import type { Prisma, Session, SessionRevocationReason, User, UserProfile } from '../../generated/prisma/client.js';

export interface SessionRevocationEvent {
  userId: string;
  sessionId?: string;
  reason: SessionRevocationReason;
}

export interface ValidatedUserSession {
  user: User & { profile: UserProfile | null };
  session: Session;
}

export type SessionValidationFailureReason =
  | 'INVALID_TOKEN'
  | 'SESSION_REPLACED'
  | 'SESSION_LOGGED_OUT'
  | 'SESSION_REVOKED'
  | 'SESSION_EXPIRED'
  | 'USER_INACTIVE';

export type SessionValidationResult =
  | ({ valid: true } & ValidatedUserSession)
  | { valid: false; reason: SessionValidationFailureReason };

export interface CreatedSession {
  token: string;
  session: Session;
}

type SessionDatabaseClient = PrismaService | Prisma.TransactionClient;

@Injectable()
export class SessionService {
  private readonly revocationSubject = new Subject<SessionRevocationEvent>();
  readonly revocationEvents$ = this.revocationSubject.asObservable();

  constructor(private readonly database: PrismaService) {}

  private hashToken(rawToken: string): string {
    return createHash('sha256').update(rawToken).digest('hex');
  }

  /**
   * Creates a single active session for the user inside a PostgreSQL transaction
   * guarded by a per-user advisory lock, revoking any previous active sessions first.
   */
  async createSession(userId: string, durationDays = 30): Promise<CreatedSession> {
    const rawToken = randomBytes(32).toString('hex');
    const tokenHash = this.hashToken(rawToken);
    const expiresAt = new Date(Date.now() + durationDays * 24 * 60 * 60 * 1000);

    const session = await this.database.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`session-create:${userId}`}, 0))`;
      await this.revokeAllUserSessions(userId, 'REPLACED', tx);

      return tx.session.create({
        data: {
          userId,
          tokenHash,
          expiresAt,
          lastReverifiedAt: new Date(),
        },
      });
    }, { timeout: 10000 });

    this.revocationSubject.next({ userId, reason: 'REPLACED' });
    return { token: rawToken, session };
  }

  async validateSessionStatus(rawToken: string): Promise<SessionValidationResult> {
    if (!rawToken || typeof rawToken !== 'string') {
      return { valid: false, reason: 'INVALID_TOKEN' };
    }

    const tokenHash = this.hashToken(rawToken);
    const session = await this.database.session.findUnique({
      where: { tokenHash },
      include: {
        user: {
          include: { profile: true },
        },
      },
    });

    if (!session) {
      return { valid: false, reason: 'INVALID_TOKEN' };
    }

    if (session.revokedAt) {
      if (session.revokedReason === 'REPLACED') {
        return { valid: false, reason: 'SESSION_REPLACED' };
      }
      if (session.revokedReason === 'LOGOUT') {
        return { valid: false, reason: 'SESSION_LOGGED_OUT' };
      }
      return { valid: false, reason: 'SESSION_REVOKED' };
    }

    if (new Date() > session.expiresAt) {
      return { valid: false, reason: 'SESSION_EXPIRED' };
    }

    if (session.user.status !== 'ACTIVE') {
      return { valid: false, reason: 'USER_INACTIVE' };
    }

    return { valid: true, user: session.user, session };
  }

  async validateSession(rawToken: string): Promise<ValidatedUserSession | null> {
    const result = await this.validateSessionStatus(rawToken);
    if (!result.valid) {
      return null;
    }
    return { user: result.user, session: result.session };
  }

  async revokeSession(sessionId: string, userId: string): Promise<boolean> {
    const session = await this.database.session.findFirst({
      where: { id: sessionId, userId, revokedAt: null },
    });
    if (!session) return false;

    const now = new Date();
    await this.database.session.update({
      where: { id: sessionId },
      data: { revokedAt: now, revokedReason: 'REVOKED' },
    });
    if (typeof this.database.notificationDevice?.updateMany === 'function') {
      await this.database.notificationDevice.updateMany({
        where: { sessionId, isActive: true },
        data: { isActive: false, invalidatedAt: now, invalidationReason: 'SESSION_REVOKED' },
      });
    }
    this.revocationSubject.next({ userId, sessionId, reason: 'REVOKED' });
    return true;
  }

  async revokeSessionByToken(rawToken: string): Promise<boolean> {
    const tokenHash = this.hashToken(rawToken);
    const session = await this.database.session.findUnique({
      where: { tokenHash },
    });
    if (!session || session.revokedAt) return false;

    const now = new Date();
    await this.database.session.update({
      where: { id: session.id },
      data: { revokedAt: now, revokedReason: 'LOGOUT' },
    });
    if (typeof this.database.notificationDevice?.updateMany === 'function') {
      await this.database.notificationDevice.updateMany({
        where: { sessionId: session.id, isActive: true },
        data: { isActive: false, invalidatedAt: now, invalidationReason: 'LOGOUT' },
      });
    }
    this.revocationSubject.next({ userId: session.userId, sessionId: session.id, reason: 'LOGOUT' });
    return true;
  }

  async listUserSessions(userId: string): Promise<Array<{ id: string; createdAt: Date; expiresAt: Date }>> {
    const sessions = await this.database.session.findMany({
      where: {
        userId,
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      select: {
        id: true,
        createdAt: true,
        expiresAt: true,
      },
      orderBy: { createdAt: 'desc' },
    });
    return sessions;
  }

  async revokeAllUserSessions(
    userId: string,
    reason: SessionRevocationReason = 'REVOKED',
    db: SessionDatabaseClient = this.database,
  ): Promise<number> {
    const now = new Date();
    const result = await db.session.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: now, revokedReason: reason },
    });
    if (typeof db.notificationDevice?.updateMany === 'function') {
      await db.notificationDevice.updateMany({
        where: { userId, isActive: true },
        data: {
          isActive: false,
          invalidatedAt: now,
          invalidationReason: reason === 'REPLACED' ? 'SESSION_REPLACED' : reason,
        },
      });
    }
    if (db === this.database && result.count > 0) {
      this.revocationSubject.next({ userId, reason });
    }
    return result.count;
  }

  notifyRevocation(event: SessionRevocationEvent): void {
    this.revocationSubject.next(event);
  }

  async markSessionReverified(sessionId: string): Promise<Session> {
    return this.database.session.update({
      where: { id: sessionId },
      data: { lastReverifiedAt: new Date() },
    });
  }
}
