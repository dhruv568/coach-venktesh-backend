import { attachTransactionFixture } from './transaction-fixture.js';
import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import { OtpService } from '../src/auth/services/otp.service.js';
import { SessionService } from '../src/auth/services/session.service.js';
import type { PrismaService } from '../src/database/prisma.service.js';
import type { User, UserProfile, Session, OtpChallenge } from '../src/generated/prisma/client.js';

interface MockChallengeRecord {
  id: string;
  phone: string;
  codeHash: string;
  attempts: number;
  maxAttempts: number;
  resendAt: Date;
  expiresAt: Date;
  consumedAt: Date | null;
  metadata?: unknown;
}

interface MockSessionRecord {
  id: string;
  userId: string;
  tokenHash: string;
  expiresAt: Date;
  revokedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  user: User & { profile: UserProfile | null };
}

test('OtpService generates challenge and verifies valid OTP code', async () => {
  let storedChallenge: MockChallengeRecord | null = null;
  const mockDb = {
    otpChallenge: {
      findFirst: async () => null,
      findUnique: async () => storedChallenge as unknown as OtpChallenge,
      create: async ({ data }: { data: { phone: string; resendAt: Date; expiresAt: Date; metadata?: unknown } }) => {
        storedChallenge = {
          id: 'test-challenge-uuid',
          phone: data.phone,
          codeHash: 'pending',
          attempts: 0,
          maxAttempts: 5,
          resendAt: data.resendAt,
          expiresAt: data.expiresAt,
          consumedAt: null,
          metadata: data.metadata,
        };
        return storedChallenge as unknown as OtpChallenge;
      },
      update: async ({ data }: { data: Partial<MockChallengeRecord> }) => {
        if (storedChallenge) {
          Object.assign(storedChallenge, data);
        }
        return storedChallenge as unknown as OtpChallenge;
      },
    },
  } as unknown as PrismaService;

  attachTransactionFixture(mockDb);
  Object.assign(mockDb.otpChallenge, { updateMany: async () => ({ count: 0 }) });
  const otpService = new OtpService(mockDb, new ConfigService({ NODE_ENV: 'test' }));
  const challenge = await otpService.createChallenge('+919876543210', { name: 'Test User' });

  assert.equal(challenge.challengeId, 'test-challenge-uuid');
  assert.ok(challenge.devOtp);
  assert.match(challenge.devOtp!, /^\d{6}$/);

  // Verification succeeds with correct OTP
  const verified = await otpService.verifyChallenge(challenge.challengeId, challenge.devOtp!);
  assert.equal(verified.phone, '+919876543210');
  assert.equal(verified.metadata?.name, 'Test User');
  assert.ok((storedChallenge as MockChallengeRecord | null)?.consumedAt);
});

test('OtpService increments attempts and rejects after max attempts', async () => {
  const challengeId = 'lockout-challenge-uuid';
  const plainCode = '123456';
  const codeHash = createHash('sha256').update(`${challengeId}:${plainCode}`).digest('hex');

  const storedChallenge: MockChallengeRecord = {
    id: challengeId,
    phone: '+919876543210',
    codeHash,
    attempts: 4,
    maxAttempts: 5,
    resendAt: new Date(Date.now() - 1000),
    expiresAt: new Date(Date.now() + 60000),
    consumedAt: null,
  };

  const mockDb = {
    otpChallenge: {
      findUnique: async () => storedChallenge as unknown as OtpChallenge,
      update: async ({ data }: { data: { attempts?: { increment?: number } } }) => {
        if (data.attempts?.increment) storedChallenge.attempts += data.attempts.increment;
        return storedChallenge as unknown as OtpChallenge;
      },
    },
  } as unknown as PrismaService;

  attachTransactionFixture(mockDb);
  Object.assign(mockDb.otpChallenge, { updateMany: async () => ({ count: 0 }) });
  const otpService = new OtpService(mockDb, new ConfigService({ NODE_ENV: 'test' }));

  // 5th attempt with wrong code fails
  await assert.rejects(
    otpService.verifyChallenge(challengeId, '000000'),
    /Invalid verification code/,
  );
  assert.equal(storedChallenge.attempts, 5);

  // 6th attempt is locked out
  await assert.rejects(
    otpService.verifyChallenge(challengeId, '123456'),
    /Maximum verification attempts exceeded/,
  );
});

test('OtpService enforces resend cooldown', async () => {
  const activeChallenge: MockChallengeRecord = {
    id: 'cooldown-challenge',
    phone: '+919876543210',
    codeHash: 'hash',
    attempts: 0,
    maxAttempts: 5,
    resendAt: new Date(Date.now() + 25000), // cooldown in future
    expiresAt: new Date(Date.now() + 300000),
    consumedAt: null,
  };

  const mockDb = {
    otpChallenge: {
      findFirst: async () => activeChallenge as unknown as OtpChallenge,
    },
  } as unknown as PrismaService;

  attachTransactionFixture(mockDb);
  Object.assign(mockDb.otpChallenge, { updateMany: async () => ({ count: 0 }) });
  const otpService = new OtpService(mockDb, new ConfigService({ NODE_ENV: 'test' }));
  await assert.rejects(
    otpService.createChallenge('+919876543210'),
    /Please wait before requesting another code/,
  );
});

test('SessionService creates, validates, and revokes hashed sessions', async () => {
  let storedSession: MockSessionRecord | null = null;
  const testUser: User & { profile: UserProfile } = {
    id: 'user-uuid',
    phone: '+919876543210',
    role: 'USER',
    status: 'ACTIVE',
    createdAt: new Date(),
    updatedAt: new Date(),
    profile: {
      id: 'prof-uuid',
      userId: 'user-uuid',
      name: 'Seeker',
      email: null,
      notificationsEnabled: false,
      bio: null,
      avatarUrl: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  };

  const mockDb = {
    session: {
      create: async ({ data }: { data: { userId: string; tokenHash: string; expiresAt: Date } }) => {
        storedSession = {
          id: 'session-uuid',
          userId: data.userId,
          tokenHash: data.tokenHash,
          expiresAt: data.expiresAt,
          revokedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          user: testUser,
        };
        return storedSession as unknown as Session;
      },
      findUnique: async ({ where }: { where: { tokenHash: string } }) => {
        if (storedSession && storedSession.tokenHash === where.tokenHash) {
          return storedSession as unknown as Session;
        }
        return null;
      },
      findFirst: async ({ where }: { where: { id: string; userId: string; revokedAt: null } }) => {
        if (storedSession && storedSession.id === where.id && storedSession.userId === where.userId) {
          return storedSession as unknown as Session;
        }
        return null;
      },
      update: async ({ data }: { data: Partial<MockSessionRecord> }) => {
        if (storedSession) {
          Object.assign(storedSession, data);
        }
        return storedSession as unknown as Session;
      },
      findMany: async () => [storedSession as unknown as Session],
    },
  } as unknown as PrismaService;

  const sessionService = new SessionService(mockDb);
  const created = await sessionService.createSession('user-uuid');

  assert.equal(created.token.length, 64); // 32 bytes hex = 64 hex chars
  assert.equal((storedSession as MockSessionRecord | null)?.userId, 'user-uuid');

  // Token validates successfully
  const validated = await sessionService.validateSession(created.token);
  assert.ok(validated);
  assert.equal(validated!.user.id, 'user-uuid');
  assert.equal(validated!.user.profile?.name, 'Seeker');

  // Revocation by token
  const revoked = await sessionService.revokeSessionByToken(created.token);
  assert.equal(revoked, true);
  assert.ok((storedSession as MockSessionRecord | null)?.revokedAt);

  // Subsequent validation fails
  const afterRevoke = await sessionService.validateSession(created.token);
  assert.equal(afterRevoke, null);
});
