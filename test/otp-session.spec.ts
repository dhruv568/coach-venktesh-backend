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
  revokedReason: 'LOGOUT' | 'REPLACED' | 'REVOKED' | null;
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

test('SessionService creates, validates, replaces, and revokes hashed sessions inside a transaction', async () => {
  const storedSessions: MockSessionRecord[] = [];
  const executedLocks: string[] = [];
  let transactionDepth = 0;
  let seq = 0;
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
    $transaction: async (work: (tx: object) => Promise<unknown>) => {
      transactionDepth++;
      try {
        return await work(mockDb);
      } finally {
        transactionDepth--;
      }
    },
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      executedLocks.push(`${strings.join('?')}:${values.join(',')}`);
      return 0;
    },
    session: {
      create: async ({ data }: { data: { userId: string; tokenHash: string; expiresAt: Date } }) => {
        assert.equal(transactionDepth, 1, 'createSession must create inside a transaction');
        const record: MockSessionRecord = {
          id: `session-uuid-${++seq}`,
          userId: data.userId,
          tokenHash: data.tokenHash,
          expiresAt: data.expiresAt,
          revokedAt: null,
          revokedReason: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          user: testUser,
        };
        storedSessions.push(record);
        return record as unknown as Session;
      },
      findUnique: async ({ where }: { where: { tokenHash: string } }) => {
        return (storedSessions.find((s) => s.tokenHash === where.tokenHash) ?? null) as unknown as Session;
      },
      findFirst: async ({ where }: { where: { id: string; userId: string; revokedAt: null } }) => {
        return (
          storedSessions.find((s) => s.id === where.id && s.userId === where.userId && s.revokedAt === null) ?? null
        ) as unknown as Session;
      },
      update: async ({
        where,
        data,
      }: {
        where: { id: string };
        data: Partial<MockSessionRecord>;
      }) => {
        const target = storedSessions.find((s) => s.id === where.id) ?? null;
        if (target) {
          Object.assign(target, data);
        }
        return target as unknown as Session;
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: { userId: string; revokedAt: null };
        data: Partial<MockSessionRecord>;
      }) => {
        assert.equal(transactionDepth, 1, 'revokeAllUserSessions in createSession must run inside the same transaction');
        let count = 0;
        for (const s of storedSessions) {
          if (s.userId === where.userId && s.revokedAt === null) {
            Object.assign(s, data);
            count++;
          }
        }
        return { count };
      },
      findMany: async ({ where }: { where: { userId: string; revokedAt: null; expiresAt: { gt: Date } } }) =>
        storedSessions.filter(
          (s) => s.userId === where.userId && s.revokedAt === null && s.expiresAt > where.expiresAt.gt,
        ) as unknown as Session[],
    },
  } as unknown as PrismaService;

  const sessionService = new SessionService(mockDb);
  const first = await sessionService.createSession('user-uuid');

  assert.equal(first.token.length, 64); // 32 bytes hex = 64 hex chars
  assert.equal(storedSessions.length, 1);
  assert.equal(storedSessions[0]?.userId, 'user-uuid');
  assert.ok(executedLocks.some((entry) => entry.includes('session-create:user-uuid')));

  // First token validates successfully
  const validated = await sessionService.validateSession(first.token);
  assert.ok(validated);
  assert.equal(validated!.user.id, 'user-uuid');
  assert.equal(validated!.user.profile?.name, 'Seeker');

  // Creating a second session revokes the first with REPLACED
  const second = await sessionService.createSession('user-uuid');
  assert.equal(storedSessions[0]?.revokedReason, 'REPLACED');
  assert.ok(storedSessions[0]?.revokedAt);
  assert.equal(storedSessions[1]?.revokedAt, null);

  assert.equal(await sessionService.validateSession(first.token), null);
  const firstStatus = await sessionService.validateSessionStatus(first.token);
  assert.deepEqual(firstStatus, { valid: false, reason: 'SESSION_REPLACED' });

  // Second token remains valid
  const secondStatus = await sessionService.validateSessionStatus(second.token);
  assert.equal(secondStatus.valid, true);

  // Revocation by token (logout) marks SESSION_LOGGED_OUT
  const revoked = await sessionService.revokeSessionByToken(second.token);
  assert.equal(revoked, true);
  assert.equal(storedSessions[1]?.revokedReason, 'LOGOUT');

  assert.equal(await sessionService.validateSession(second.token), null);
  assert.deepEqual(await sessionService.validateSessionStatus(second.token), {
    valid: false,
    reason: 'SESSION_LOGGED_OUT',
  });

  // Expired token marks SESSION_EXPIRED
  const third = await sessionService.createSession('user-uuid');
  storedSessions[2]!.expiresAt = new Date(Date.now() - 1000);
  assert.equal(await sessionService.validateSession(third.token), null);
  assert.deepEqual(await sessionService.validateSessionStatus(third.token), {
    valid: false,
    reason: 'SESSION_EXPIRED',
  });
});
