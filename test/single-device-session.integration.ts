import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { randomInt, randomUUID } from 'node:crypto';
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import dotenv from 'dotenv';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import type { Server } from 'node:http';
import request from 'supertest';
import { PrismaService } from '../src/database/prisma.service.js';
import { SessionService } from '../src/auth/services/session.service.js';
import { configureHttp } from '../src/common/http.js';

let owner: PrismaService;
let runtime: PrismaService;
let app: INestApplication;
let server: Server;
const userId = randomUUID();
const phone = `+1${randomInt(2000000000, 9999999999)}`;

before(async () => {
  const env = dotenv.parse(readFileSync('.env'));
  const migration = dotenv.parse(readFileSync('.env.migration'));
  for (const url of [env['DATABASE_URL'], migration['MIGRATION_DATABASE_URL']]) {
    assert.ok(url, 'Local integration credentials required');
    const target = new URL(url);
    assert.ok(
      ['127.0.0.1', 'localhost'].includes(target.hostname) && /_(dev|test)$/.test(target.pathname),
      'Refusing a non-local development/test target',
    );
  }
  Object.assign(process.env, {
    NODE_ENV: 'test',
    PORT: '3000',
    DATABASE_URL: env['DATABASE_URL'],
    CORS_ALLOWED_ORIGINS: '',
  });
  owner = new PrismaService(new ConfigService({ DATABASE_URL: migration['MIGRATION_DATABASE_URL'] }));
  runtime = new PrismaService(new ConfigService({ DATABASE_URL: env['DATABASE_URL'] }));
  await owner.user.create({
    data: {
      id: userId,
      phone,
      profile: { create: { name: 'Single Device Test User' } },
    },
  });

  const { AppModule } = await import('../src/app.module.js');
  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(PrismaService)
    .useValue(runtime)
    .compile();
  app = module.createNestApplication({ logger: false });
  configureHttp(app, () => {});
  await app.listen(0, '127.0.0.1');
  server = app.getHttpServer() as Server;
});

after(async () => {
  await app?.close();
  if (owner) {
    await owner.otpChallenge.deleteMany({ where: { phone } });
    await owner.user.deleteMany({ where: { id: userId } });
    await owner.$disconnect();
  }
  await runtime?.$disconnect();
});

test('PostgreSQL single-device login enforces per-user lock, single active session, and SESSION_REPLACED', async () => {
  const sessions = new SessionService(runtime);

  // Device A login
  const deviceA = await sessions.createSession(userId);
  await request(server)
    .get('/api/v1/auth/session')
    .set('Authorization', `Bearer ${deviceA.token}`)
    .expect(200);

  // Unsuccessful OTP attempt does not revoke Device A
  const challengeRes = await request(server)
    .post('/api/v1/auth/request-otp')
    .send({ phone })
    .expect(200);
  await request(server)
    .post('/api/v1/auth/verify-otp')
    .send({ challengeId: challengeRes.body.challengeId, code: '000000' })
    .expect(401);
  await request(server)
    .get('/api/v1/auth/session')
    .set('Authorization', `Bearer ${deviceA.token}`)
    .expect(200);

  // Device B verifies OTP -> revokes Device A with SESSION_REPLACED
  const verifyB = await request(server)
    .post('/api/v1/auth/verify-otp')
    .send({ challengeId: challengeRes.body.challengeId, code: challengeRes.body.devOtp })
    .expect(200);
  const tokenB = verifyB.body.token as string;

  const rejectedA = await request(server)
    .get('/api/v1/profile')
    .set('Authorization', `Bearer ${deviceA.token}`)
    .expect(401);
  assert.equal(rejectedA.body.code, 'SESSION_REPLACED');

  await request(server)
    .get('/api/v1/auth/session')
    .set('Authorization', `Bearer ${tokenB}`)
    .expect(200);

  // Simultaneous session creations serialize cleanly and leave exactly 1 active session
  const concurrent = await Promise.all(
    Array.from({ length: 8 }, () => sessions.createSession(userId)),
  );
  const activeCount = await runtime.session.count({
    where: { userId, revokedAt: null },
  });
  assert.equal(activeCount, 1);

  const statuses = await Promise.all(
    concurrent.map((c) =>
      request(server)
        .get('/api/v1/auth/session')
        .set('Authorization', `Bearer ${c.token}`),
    ),
  );
  assert.equal(statuses.filter((r) => r.status === 200).length, 1);
  assert.equal(
    statuses.filter((r) => r.status === 401 && r.body.code === 'SESSION_REPLACED').length,
    7,
  );
});
