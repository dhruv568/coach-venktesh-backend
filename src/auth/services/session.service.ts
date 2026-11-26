import { randomBytes, createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service.js';
import type { Session, User, UserProfile } from '../../generated/prisma/client.js';

export interface ValidatedUserSession {
  user: User & { profile: UserProfile | null };
  session: Session;
}

export interface CreatedSession {
  token: string;
  session: Session;
}

@Injectable()
export class SessionService {
  constructor(private readonly database: PrismaService) {}

  private hashToken(rawToken: string): string {
    return createHash('sha256').update(rawToken).digest('hex');
  }

  async createSession(userId: string, durationDays = 30): Promise<CreatedSession> {
    const rawToken = randomBytes(32).toString('hex');
    const tokenHash = this.hashToken(rawToken);
    const expiresAt = new Date(Date.now() + durationDays * 24 * 60 * 60 * 1000);

    const session = await this.database.session.create({
      data: {
        userId,
        tokenHash,
        expiresAt,
      },
    });

    return { token: rawToken, session };
  }

  async validateSession(rawToken: string): Promise<ValidatedUserSession | null> {
    if (!rawToken || typeof rawToken !== 'string') {
      return null;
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

    if (!session || session.revokedAt) {
      return null;
    }

    if (new Date() > session.expiresAt) {
      return null;
    }

    if (session.user.status !== 'ACTIVE') {
      return null;
    }

    return { user: session.user, session };
  }

  async revokeSession(sessionId: string, userId: string): Promise<boolean> {
    const session = await this.database.session.findFirst({
      where: { id: sessionId, userId, revokedAt: null },
    });
    if (!session) return false;

    await this.database.session.update({
      where: { id: sessionId },
      data: { revokedAt: new Date() },
    });
    return true;
  }

  async revokeSessionByToken(rawToken: string): Promise<boolean> {
    const tokenHash = this.hashToken(rawToken);
    const session = await this.database.session.findUnique({
      where: { tokenHash },
    });
    if (!session || session.revokedAt) return false;

    await this.database.session.update({
      where: { id: session.id },
      data: { revokedAt: new Date() },
    });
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

  async revokeAllUserSessions(userId: string): Promise<number> {
    const result = await this.database.session.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return result.count;
  }
}
