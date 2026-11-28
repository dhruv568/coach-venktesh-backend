import { attachTransactionFixture } from './transaction-fixture.js';
import 'reflect-metadata';
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { Server } from 'node:http';
import { PrismaService } from '../src/database/prisma.service.js';
import { configureHttp } from '../src/common/http.js';
import { randomUUID } from 'node:crypto';
import type { User, UserProfile, Session, OtpChallenge, UserRole, UserStatus } from '../src/generated/prisma/client.js';

let app: INestApplication;
let server: Server;

interface MockUserData {
  id: string;
  phone: string;
  role: UserRole;
  status: UserStatus;
  createdAt: Date;
  updatedAt: Date;
}

interface MockProfileData {
  id: string;
  userId: string;
  name: string;
  email: string | null;
  notificationsEnabled: boolean;
  bio: string | null;
  avatarUrl: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface MockSessionData {
  id: string;
  userId: string;
  tokenHash: string;
  expiresAt: Date;
  revokedAt: Date | null;
  revokedReason: 'LOGOUT' | 'REPLACED' | 'REVOKED' | null;
  lastReverifiedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

interface MockChallengeData {
  id: string;
  phone: string;
  codeHash: string;
  attempts: number;
  maxAttempts: number;
  resendAt: Date;
  expiresAt: Date;
  consumedAt: Date | null;
  metadata?: unknown;
  createdAt: Date;
  updatedAt: Date;
}

// In-memory mock storage for e2e test
const mockUsers = new Map<string, MockUserData>();
const mockProfiles = new Map<string, MockProfileData>();
const mockSessions = new Map<string, MockSessionData>();
const mockChallenges = new Map<string, MockChallengeData>();

before(async () => {
  Object.assign(process.env, {
    NODE_ENV: 'test',
    PORT: '3000',
    DATABASE_URL: 'postgresql://fixture:fixture_only@127.0.0.1:5432/fixture_test',
    CORS_ALLOWED_ORIGINS: 'https://allowed.example.test',
  });

  const mockPrisma = {
    isAvailable: async () => true,
    user: {
      findUnique: async ({ where }: { where: { phone?: string; id?: string } }) => {
        if (where.phone) {
          for (const u of mockUsers.values()) {
            if (u.phone === where.phone) {
              const profile = mockProfiles.get(u.id) ?? null;
              return { ...u, profile } as unknown as User & { profile: UserProfile | null };
            }
          }
        }
        if (where.id) {
          const u = mockUsers.get(where.id);
          if (u) {
            const profile = mockProfiles.get(u.id) ?? null;
            return { ...u, profile } as unknown as User & { profile: UserProfile | null };
          }
        }
        return null;
      },
      create: async ({ data }: { data: { phone: string; role?: UserRole; status?: UserStatus; profile?: { create?: { name?: string; email?: string | null; notificationsEnabled?: boolean } } } }) => {
        const id = randomUUID();
        const user: MockUserData = {
          id,
          phone: data.phone,
          role: data.role ?? 'USER',
          status: data.status ?? 'ACTIVE',
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        mockUsers.set(id, user);
        if (data.profile?.create) {
          const profile: MockProfileData = {
            id: randomUUID(),
            userId: id,
            name: data.profile.create.name ?? 'Guest',
            email: data.profile.create.email ?? null,
            notificationsEnabled: data.profile.create.notificationsEnabled ?? false,
            bio: null,
            avatarUrl: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          };
          mockProfiles.set(id, profile);
          return { ...user, profile } as unknown as User & { profile: UserProfile | null };
        }
        return user as unknown as User;
      },
    },
    userProfile: {
      create: async ({ data }: { data: { userId: string; name?: string; email?: string | null; notificationsEnabled?: boolean; bio?: string | null; avatarUrl?: string | null } }) => {
        const profile: MockProfileData = {
          id: randomUUID(),
          userId: data.userId,
          name: data.name ?? 'Guest',
          email: data.email ?? null,
          notificationsEnabled: data.notificationsEnabled ?? false,
          bio: data.bio ?? null,
          avatarUrl: data.avatarUrl ?? null,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        mockProfiles.set(data.userId, profile);
        return profile as unknown as UserProfile;
      },
      upsert: async ({ where, update, create }: { where: { userId: string }; update: Partial<MockProfileData>; create: Partial<MockProfileData> }) => {
        let profile = mockProfiles.get(where.userId);
        if (!profile) {
          profile = {
            id: randomUUID(),
            userId: where.userId,
            name: create.name ?? 'Guest',
            email: create.email ?? null,
            notificationsEnabled: create.notificationsEnabled ?? false,
            bio: create.bio ?? null,
            avatarUrl: create.avatarUrl ?? null,
            createdAt: new Date(),
            updatedAt: new Date(),
          };
        } else {
          profile = { ...profile, ...update, updatedAt: new Date() };
        }
        mockProfiles.set(where.userId, profile);
        return profile as unknown as UserProfile;
      },
    },
    session: {
      create: async ({ data }: { data: { userId: string; tokenHash: string; expiresAt: Date; lastReverifiedAt?: Date } }) => {
        const id = randomUUID();
        const session: MockSessionData = {
          id,
          userId: data.userId,
          tokenHash: data.tokenHash,
          expiresAt: data.expiresAt,
          revokedAt: null,
          revokedReason: null,
          lastReverifiedAt: data.lastReverifiedAt ?? new Date(),
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        mockSessions.set(id, session);
        return session as unknown as Session;
      },
      findUnique: async ({ where }: { where: { tokenHash: string } }) => {
        if (where.tokenHash) {
          for (const s of mockSessions.values()) {
            if (s.tokenHash === where.tokenHash) {
              const user = mockUsers.get(s.userId);
              const profile = mockProfiles.get(s.userId) ?? null;
              return { ...s, user: { ...user, profile } } as unknown as Session & { user: User & { profile: UserProfile | null } };
            }
          }
        }
        return null;
      },
      findFirst: async ({ where }: { where: { id: string; userId: string; revokedAt: null } }) => {
        const s = mockSessions.get(where.id);
        if (s && s.userId === where.userId && !s.revokedAt) {
          return s as unknown as Session;
        }
        return null;
      },
      findMany: async ({ where }: { where: { userId: string; revokedAt: null; expiresAt: { gt: Date } } }) => {
        const list: Array<{ id: string; createdAt: Date; expiresAt: Date }> = [];
        for (const s of mockSessions.values()) {
          if (s.userId === where.userId && !s.revokedAt && s.expiresAt > new Date()) {
            list.push({ id: s.id, createdAt: s.createdAt, expiresAt: s.expiresAt });
          }
        }
        return list;
      },
      update: async ({ where, data }: { where: { id: string }; data: Partial<MockSessionData> }) => {
        const s = mockSessions.get(where.id);
        if (s) {
          Object.assign(s, data);
          return s as unknown as Session;
        }
        return null;
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: { userId: string; revokedAt: null };
        data: Partial<MockSessionData>;
      }) => {
        let count = 0;
        for (const s of mockSessions.values()) {
          if (s.userId === where.userId && s.revokedAt === null) {
            Object.assign(s, data);
            count++;
          }
        }
        return { count };
      },
    },
    otpChallenge: {
      findFirst: async ({ where }: { where: { phone: string; consumedAt: null; expiresAt: { gt: Date }; resendAt: { gt: Date } } }) => {
        const now = new Date();
        for (const c of mockChallenges.values()) {
          if (c.phone === where.phone && !c.consumedAt && c.expiresAt > now && c.resendAt > now) {
            return c as unknown as OtpChallenge;
          }
        }
        return null;
      },
      findUnique: async ({ where }: { where: { id: string } }) => {
        const c = mockChallenges.get(where.id);
        return (c ?? null) as unknown as OtpChallenge;
      },
      create: async ({ data }: { data: { phone: string; codeHash: string; resendAt: Date; expiresAt: Date; metadata?: unknown } }) => {
        const id = randomUUID();
        const challenge: MockChallengeData = {
          id,
          phone: data.phone,
          codeHash: data.codeHash,
          attempts: 0,
          maxAttempts: 5,
          resendAt: data.resendAt,
          expiresAt: data.expiresAt,
          consumedAt: null,
          metadata: data.metadata,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        mockChallenges.set(id, challenge);
        return challenge as unknown as OtpChallenge;
      },
      update: async ({ where, data }: { where: { id: string }; data: { attempts?: { increment?: number }; consumedAt?: Date; codeHash?: string } }) => {
        const c = mockChallenges.get(where.id);
        if (c) {
          if (data.attempts?.increment) c.attempts += data.attempts.increment;
          if (data.consumedAt) c.consumedAt = data.consumedAt;
          if (data.codeHash) c.codeHash = data.codeHash;
          return c as unknown as OtpChallenge;
        }
        return null;
      },
    },
  };

  attachTransactionFixture(mockPrisma);
  Object.assign(mockPrisma.otpChallenge, { updateMany: async ({ where, data }: { where: { phone: string }; data: { consumedAt: Date } }) => {
    let count = 0;
    for (const record of mockChallenges.values()) if (record.phone === where.phone && !record.consumedAt) { record.consumedAt = data.consumedAt; count++; }
    return { count };
  } });
  const { AppModule } = await import('../src/app.module.js');
  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(PrismaService)
    .useValue(mockPrisma)
    .compile();

  app = module.createNestApplication({ logger: false });
  configureHttp(app);
  await app.listen(0, '127.0.0.1');
  server = app.getHttpServer() as Server;
});

after(async () => {
  await app?.close();
});

test('auth OTP request flow enforces validation and resend cooldown', async () => {
  // Reject invalid phone
  await request(server)
    .post('/api/v1/auth/request-otp')
    .send({ phone: '123' })
    .expect(400);

  // Reject unknown fields
  await request(server)
    .post('/api/v1/auth/request-otp')
    .send({ phone: '+919876543210', hackerField: true })
    .expect(400);

  // Successful OTP request
  const res = await request(server)
    .post('/api/v1/auth/request-otp')
    .send({ phone: '9876543210', name: 'Dr. Venktesh Seeker' })
    .expect(200);

  assert.ok(res.body.challengeId);
  assert.ok(res.body.devOtp);
  assert.equal(res.body.devOtp.length, 6);

  // Immediate second request triggers 429 cooldown
  const cooldownRes = await request(server)
    .post('/api/v1/auth/request-otp')
    .send({ phone: '+919876543210' })
    .expect(429);
  assert.equal(cooldownRes.body.error, 'Request failed');
});

test('auth OTP verification, session generation, and protected profile lifecycle', async () => {
  // Request OTP for a new user
  const reqRes = await request(server)
    .post('/api/v1/auth/request-otp')
    .send({ phone: '+919123456789', name: 'Ananya Sharma', email: 'ananya@example.test' })
    .expect(200);

  const { challengeId, devOtp } = reqRes.body as { challengeId: string; devOtp: string };

  // Invalid verification code rejected with 401
  await request(server)
    .post('/api/v1/auth/verify-otp')
    .send({ challengeId, code: '000000' })
    .expect(401);

  // Correct verification code succeeds and returns bearer token
  const verifyRes = await request(server)
    .post('/api/v1/auth/verify-otp')
    .send({ challengeId, code: devOtp })
    .expect(200);

  assert.ok(verifyRes.body.token);
  assert.equal(verifyRes.body.user.phone, '+919123456789');
  assert.equal(verifyRes.body.profile.name, 'Ananya Sharma');
  assert.equal(verifyRes.body.profile.email, 'ananya@example.test');
  const token = verifyRes.body.token as string;

  // Reusing the same challenge is rejected
  await request(server)
    .post('/api/v1/auth/verify-otp')
    .send({ challengeId, code: devOtp })
    .expect(401);

  // Protected route GET /profile without token is rejected
  await request(server).get('/api/v1/profile').expect(401);

  // Protected route GET /profile with invalid token is rejected
  await request(server)
    .get('/api/v1/profile')
    .set('Authorization', 'Bearer invalid_token_value')
    .expect(401);

  // Protected route GET /profile with valid token returns profile
  const profileRes = await request(server)
    .get('/api/v1/profile')
    .set('Authorization', `Bearer ${token}`)
    .expect(200);

  assert.equal(profileRes.body.phone, '+919123456789');
  assert.equal(profileRes.body.profile.name, 'Ananya Sharma');
  assert.equal(profileRes.body.profile.notificationsEnabled, false);

  // PATCH /profile updates profile fields
  const updateRes = await request(server)
    .patch('/api/v1/profile')
    .set('Authorization', `Bearer ${token}`)
    .send({ name: 'Ananya S.', notificationsEnabled: true, bio: 'Spiritual seeker' })
    .expect(200);

  assert.equal(updateRes.body.profile.name, 'Ananya S.');
  assert.equal(updateRes.body.profile.notificationsEnabled, true);
  assert.equal(updateRes.body.profile.bio, 'Spiritual seeker');

  // PATCH /profile with unknown fields is rejected (strict validation)
  await request(server)
    .patch('/api/v1/profile')
    .set('Authorization', `Bearer ${token}`)
    .send({ illegalRole: 'ADMIN' })
    .expect(400);

  // List active sessions
  const sessionsRes = await request(server)
    .get('/api/v1/auth/sessions')
    .set('Authorization', `Bearer ${token}`)
    .expect(200);
  assert.equal(sessionsRes.body.sessions.length, 1);

  // Logout revokes session
  await request(server)
    .post('/api/v1/auth/logout')
    .set('Authorization', `Bearer ${token}`)
    .expect(200);

  // Subsequent profile request returns 401 Unauthorized with SESSION_LOGGED_OUT (not SESSION_REPLACED)
  const afterLogoutRes = await request(server)
    .get('/api/v1/profile')
    .set('Authorization', `Bearer ${token}`)
    .expect(401);
  assert.equal(afterLogoutRes.body.code, 'SESSION_LOGGED_OUT');
});

test('single-device login revokes previous device with SESSION_REPLACED and preserves session on failed OTP', async () => {
  const phone = '+919888777666';

  // Device A signs in
  const reqA = await request(server)
    .post('/api/v1/auth/request-otp')
    .send({ phone, name: 'Single Device User' })
    .expect(200);
  const verifyA = await request(server)
    .post('/api/v1/auth/verify-otp')
    .send({ challengeId: reqA.body.challengeId, code: reqA.body.devOtp })
    .expect(200);
  const tokenA = verifyA.body.token as string;

  await request(server)
    .get('/api/v1/auth/session')
    .set('Authorization', `Bearer ${tokenA}`)
    .expect(200);

  // Clear resend cooldown in mock storage so Device B can request an OTP immediately
  for (const c of mockChallenges.values()) {
    if (c.phone === phone) {
      c.resendAt = new Date(0);
    }
  }

  // Device B requests OTP and enters a wrong code first -> Device A must stay authenticated
  const reqB = await request(server)
    .post('/api/v1/auth/request-otp')
    .send({ phone })
    .expect(200);

  await request(server)
    .post('/api/v1/auth/verify-otp')
    .send({ challengeId: reqB.body.challengeId, code: '000000' })
    .expect(401);

  await request(server)
    .get('/api/v1/auth/session')
    .set('Authorization', `Bearer ${tokenA}`)
    .expect(200);

  // Device B submits correct OTP -> Device B succeeds, Device A gets SESSION_REPLACED
  const verifyB = await request(server)
    .post('/api/v1/auth/verify-otp')
    .send({ challengeId: reqB.body.challengeId, code: reqB.body.devOtp })
    .expect(200);
  const tokenB = verifyB.body.token as string;
  assert.notEqual(tokenA, tokenB);

  const rejectedSession = await request(server)
    .get('/api/v1/auth/session')
    .set('Authorization', `Bearer ${tokenA}`)
    .expect(401);
  assert.equal(rejectedSession.body.code, 'SESSION_REPLACED');

  const rejectedProfile = await request(server)
    .get('/api/v1/profile')
    .set('Authorization', `Bearer ${tokenA}`)
    .expect(401);
  assert.equal(rejectedProfile.body.code, 'SESSION_REPLACED');

  // Device B stays authenticated and sees only 1 active session
  await request(server)
    .get('/api/v1/auth/session')
    .set('Authorization', `Bearer ${tokenB}`)
    .expect(200);
  const sessionsRes = await request(server)
    .get('/api/v1/auth/sessions')
    .set('Authorization', `Bearer ${tokenB}`)
    .expect(200);
  assert.equal(sessionsRes.body.sessions.length, 1);

  // Expired session returns SESSION_EXPIRED rather than SESSION_REPLACED
  for (const s of mockSessions.values()) {
    if (s.revokedAt === null) {
      s.expiresAt = new Date(Date.now() - 1000);
    }
  }
  const expiredRes = await request(server)
    .get('/api/v1/auth/session')
    .set('Authorization', `Bearer ${tokenB}`)
    .expect(401);
  assert.equal(expiredRes.body.code, 'SESSION_EXPIRED');
});
