import 'reflect-metadata';
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { Test } from '@nestjs/testing';
import { Body, Controller, Get, Post } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { IsString, MaxLength } from 'class-validator';
import request from 'supertest';
import type { Server } from 'node:http';
import { PrismaService } from '../src/database/prisma.service.js';
import { configureHttp } from '../src/common/http.js';

class InputDto { @IsString() @MaxLength(30) name!: string; }
@Controller('test-only')
class TestController {
  @Get('failure') fail(): never { throw new Error('DATABASE_SECRET_MARKER'); }
  @Post('validation') validate(@Body() input: InputDto): InputDto { return input; }
}

let app: INestApplication;
let server: Server;
let available = true;
const logs: Record<string, string | number>[] = [];

before(async () => {
  Object.assign(process.env, { NODE_ENV: 'test', PORT: '3000', DATABASE_URL: 'postgresql://fixture:fixture_only@127.0.0.1:5432/fixture_test', CORS_ALLOWED_ORIGINS: 'https://allowed.example.test' });
  const { AppModule } = await import('../src/app.module.js');
  const module = await Test.createTestingModule({ imports: [AppModule], controllers: [TestController] }).overrideProvider(PrismaService).useValue({ isAvailable: async () => available }).compile();
  app = module.createNestApplication({ logger: false });
  configureHttp(app, entry => logs.push(entry));
  await app.listen(0, '127.0.0.1');
  server = app.getHttpServer() as Server;
});
after(async () => { await app?.close(); });

test('application starts and health returns safe 200 with security headers', async () => {
  const response = await request(server).get('/api/v1/health').expect(200);
  assert.deepEqual(response.body, { status: 'ok', environment: 'test', database: 'up' });
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.match(String(response.headers['x-request-id']), /^[a-f0-9-]{36}$/);
  assert.equal(response.headers['x-powered-by'], undefined);
});
test('database unavailable returns 503 and can recover', async () => {
  available = false;
  const response = await request(server).get('/api/v1/health').expect(503);
  assert.deepEqual(response.body, { status: 'degraded', environment: 'test', database: 'down' });
  available = true;
  await request(server).get('/api/v1/health').expect(200);
});
test('unknown routes and server errors have consistent safe responses', async () => {
  const missing = await request(server).get('/api/v1/no-route?secret=PRIVATE').expect(404);
  assert.equal(missing.body.error, 'Resource not found');
  const failure = await request(server).get('/api/v1/test-only/failure').expect(500);
  assert.equal(failure.body.error, 'Internal server error');
  assert.doesNotMatch(JSON.stringify(failure.body), /DATABASE_SECRET|stack/);
});
test('CORS denies unlisted origins and allows exact configured origin', async () => {
  await request(server).get('/api/v1/health').set('Origin', 'https://evil.example.test').expect(403);
  const response = await request(server).get('/api/v1/health').set('Origin', 'https://allowed.example.test').expect(200);
  assert.equal(response.headers['access-control-allow-origin'], 'https://allowed.example.test');
  assert.equal(response.headers['access-control-allow-credentials'], undefined);
  await request(server).options('/api/v1/health').set('Origin', 'https://allowed.example.test').set('Access-Control-Request-Method', 'GET').expect(204);
});
test('global validation rejects unknown fields, wrong types and malformed JSON', async () => {
  await request(server).post('/api/v1/test-only/validation').send({ name: 'Seeker' }).expect(201);
  await request(server).post('/api/v1/test-only/validation').send({ name: 'Seeker', admin: true }).expect(400);
  await request(server).post('/api/v1/test-only/validation').send({ name: 123 }).expect(400);
  await request(server).post('/api/v1/test-only/validation').set('Content-Type', 'application/json').send('{broken').expect(400);
  await request(server).post('/api/v1/test-only/validation').send({ name: 'x'.repeat(110000) }).expect(413);
});
test('request logs omit credentials, bodies, query strings and untrusted IDs', async () => {
  await request(server).get('/api/v1/health?token=SECRET_MARKER').set('Authorization', 'Bearer SECRET_MARKER').set('Cookie', 'session=SECRET_MARKER').set('X-Request-Id', 'SECRET_MARKER').expect(200);
  assert.ok(logs.length > 0);
  assert.doesNotMatch(JSON.stringify(logs), /SECRET_MARKER|PRIVATE|DATABASE_SECRET|Bearer|cookie|token/i);
  assert.deepEqual(Object.keys(logs.at(-1)!).sort(), ['durationMs', 'method', 'requestId', 'statusCode']);
});
