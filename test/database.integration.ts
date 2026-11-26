import 'reflect-metadata';
import 'dotenv/config';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../src/database/prisma.service.js';

test('real dedicated PostgreSQL database is connected and migrated using restricted API role', async () => {
  assert.ok(process.env['DATABASE_URL'], 'DATABASE_URL is required; integration verification is not simulated');
  const database = new PrismaService(new ConfigService({ DATABASE_URL: process.env['DATABASE_URL'] }));
  try {
    assert.equal(await database.isAvailable(), true);
    assert.deepEqual(await database.systemMetadata.findMany(), []);
    const roles = await database.$queryRaw<{ rolsuper: boolean; rolcreatedb: boolean; rolcreaterole: boolean }[]>`SELECT rolsuper, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname = current_user`;
    assert.deepEqual(roles[0], { rolsuper: false, rolcreatedb: false, rolcreaterole: false });
    await assert.rejects(database.$executeRawUnsafe('CREATE TABLE forbidden_ddl (id integer)'));

    // Verify DML permissions on Phase B2 tables with coach_api
    const testPhone = `+9199999${Math.floor(10000 + Math.random() * 90000)}`;
    const createdUser = await database.user.create({
      data: {
        phone: testPhone,
        profile: {
          create: {
            name: 'Integration Test User',
            email: 'integration@example.test',
          },
        },
      },
      include: { profile: true },
    });
    assert.ok(createdUser.id);
    assert.equal(createdUser.profile?.name, 'Integration Test User');

    // Test session insertion and revocation
    const tokenHash = `test_token_hash_${Date.now()}`;
    const session = await database.session.create({
      data: {
        userId: createdUser.id,
        tokenHash,
        expiresAt: new Date(Date.now() + 86400000),
      },
    });
    assert.ok(session.id);

    // Test OTP challenge insertion
    const challenge = await database.otpChallenge.create({
      data: {
        phone: testPhone,
        codeHash: 'dummy_hash',
        resendAt: new Date(),
        expiresAt: new Date(Date.now() + 300000),
      },
    });
    assert.ok(challenge.id);

    // Cleanup test data (cascade deletes profile and sessions)
    await database.otpChallenge.delete({ where: { id: challenge.id } });
    await database.user.delete({ where: { id: createdUser.id } });
  } finally { await database.$disconnect(); }
});
