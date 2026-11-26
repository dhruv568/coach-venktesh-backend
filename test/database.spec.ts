import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../src/database/prisma.service.js';

test('database connectivity returns a safe boolean for success and failure', async () => {
  const database = new PrismaService(new ConfigService({ DATABASE_URL: 'postgresql://fixture:fixture_only@127.0.0.1:5432/fixture_test' }));
  Object.defineProperty(database, '$queryRaw', { configurable: true, value: async () => [{ value: 1 }] });
  assert.equal(await database.isAvailable(), true);
  Object.defineProperty(database, '$queryRaw', { value: async () => { throw new Error('credential-must-not-escape'); } });
  assert.equal(await database.isAvailable(), false);
  await database.onModuleDestroy();
});
