import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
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
import { AuditService } from '../src/admin/audit.service.js';
import { ZOOM_HTTP_TRANSPORT, type ZoomHttpTransport } from '../src/zoom/zoom.service.js';

let app: INestApplication, db: PrismaService, owner: PrismaService, server: Server, token: string, categoryId: string;
let mode = 'ok', failAudit = false, creates = 0, deletes = 0;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
before(async () => {
  assert.ok(process.env.LOCAL_REGRESSION_DATABASE, 'Run only via isolated local regression runner');
  const env = dotenv.parse(readFileSync('.env'));
  const migration = dotenv.parse(readFileSync('.env.migration'));
  Object.assign(process.env, env, { PORT: '3000', ZOOM_ENABLED: 'true', ZOOM_ACCOUNT_ID: 'test-account', ZOOM_CLIENT_ID: 'test-client', ZOOM_CLIENT_SECRET: 'test-secret', ZOOM_HOST_USER_ID: 'test-host' });
  db = new PrismaService(new ConfigService({ DATABASE_URL: env.DATABASE_URL }));
  owner = new PrismaService(new ConfigService({ DATABASE_URL: migration.MIGRATION_DATABASE_URL }));
  const transport: ZoomHttpTransport = async (url, init) => {
    if (url.includes('/oauth/token')) return json({ access_token: 'test-token', expires_in: 3600 });
    if (init?.method === 'DELETE') { deletes++; if (mode === 'cleanup') return json({ message: 'provider failure' }, 500); return new Response(null, { status: 204 }); }
    if (init?.method === 'POST' && url.endsWith('/meetings')) {
      creates++;
      if (mode === 'api') return json({ message: 'missing scopes' }, 403);
      return json({ id: String(900000 + creates), join_url: 'https://zoom.us/j/test', start_url: 'https://zoom.us/s/private' }, 201);
    }
    throw new Error('Unexpected provider request');
  };
  const { AppModule } = await import('../src/app.module.js');
  const audit = new AuditService(db);
  const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(PrismaService).useValue(db)
    .overrideProvider(ZOOM_HTTP_TRANSPORT).useValue(transport)
    .overrideProvider(AuditService).useValue({ record: async (...args: Parameters<AuditService['record']>) => { if (failAudit) throw new Error('private database failure'); return audit.record(...args); } }).compile();
  app = module.createNestApplication({ logger: false }); configureHttp(app, () => {}); await app.listen(0, '127.0.0.1'); server = app.getHttpServer() as Server;
  const user = await owner.user.create({ data: { phone: '+19990004100', role: 'SUPER_ADMIN', status: 'ACTIVE' } });
  token = (await app.get(SessionService).createSession(user.id)).token;
  categoryId = (await owner.category.create({ data: { name: 'Phase41', slug: randomUUID(), description: 'Test' } })).id;
});
after(async () => { await app?.close(); await db?.$disconnect(); await owner?.$disconnect(); });
const post = (path: string, body: object) => request(server).post(`/api/v1/admin/${path}`).set('Authorization', `Bearer ${token}`).send(body);
const course = (priceMinor = 0) => ({ categoryId, title: 'Test Course', slug: randomUUID(), shortDescription: 'Short', fullDescription: 'Full', instructorName: 'Coach', priceMinor, originalPriceMinor: null, validityDays: null, validityLabel: null, deliveryMode: null, deliveryLabel: null, thumbnailReference: null, outcomes: [], isNew: false, difficultyLevel: 'BEGINNER', visibility: 'PUBLIC', isFeatured: false });
const live = (priceMinor = 0) => ({ title: 'Test Live', slug: randomUUID(), description: 'Preparation', instructorName: 'Coach', startAt: '2027-01-15T13:30:00.000Z', timezone: 'Asia/Kolkata', durationMinutes: 60, capacity: 100, accessType: priceMinor ? 'PAID' : 'FREE', priceMinor, courseId: null, thumbnailReference: null, publicationStatus: 'PUBLISHED', createZoomMeeting: true });
for (const price of [0, 9975]) test(`course UI payload persists with runtime role: ${price}`, async () => {
  const body = course(price); const res = await post('courses', body).expect(201);
  assert.equal(res.body.priceMinor, price); assert.ok(await db.course.findUnique({ where: { id: res.body.id } }));
  await post('courses', body).expect(409);
});
for (const price of [0, 10000]) test(`live class persists confirmed Zoom and price: ${price}`, async () => {
  const res = await post('live-sessions', live(price)).expect(201);
  assert.ok(res.body.zoomMeetingId); assert.equal(res.body.priceMinor, price); assert.equal(res.body.zoomStartUrl, undefined);
});
test('old UI Zoom flag is rejected before provider calls', async () => {
  const { createZoomMeeting: _, ...body } = live(); void _; const before = creates;
  const res = await post('live-sessions', { ...body, autoCreateZoom: true }).expect(400);
  assert.match(res.body.message, /autoCreateZoom/); assert.equal(creates, before);
});
test('invalid inputs and unauthorized creation are rejected', async () => {
  await post('courses', { ...course(), priceMinor: -1 }).expect(400);
  for (const patch of [{ durationMinutes: 0 }, { capacity: 0 }, { timezone: 'Invalid/Zone' }, { startAt: 'invalid' }, { accessType: 'PAID', priceMinor: 0 }, { priceMinor: 100 }]) await post('live-sessions', { ...live(), ...patch }).expect(400);
  for (const path of ['courses', 'live-sessions']) await request(server).post(`/api/v1/admin/${path}`).send({}).expect(401);
});
test('concurrent retries create one provider meeting and one database record', async () => {
  const body = live(); const before = creates;
  const results = await Promise.all([post('live-sessions', body), post('live-sessions', body)]);
  assert.deepEqual(results.map(r => r.status).sort(), [201, 409]); assert.equal(creates - before, 1);
  assert.equal(await db.liveSession.count({ where: { slug: body.slug } }), 1);
});
test('Zoom API failure never persists or reports success', async () => {
  mode = 'api'; const body = live();
  try { await post('live-sessions', body).expect(503); assert.equal(await db.liveSession.count({ where: { slug: body.slug } }), 0); } finally { mode = 'ok'; }
});
test('audit/database failure rolls back course and compensates Zoom creation', async () => {
  failAudit = true; const c = course(), l = live(), before = deletes;
  try {
    const res = await post('courses', c).expect(500); assert.doesNotMatch(JSON.stringify(res.body), /private database/);
    await post('live-sessions', l).expect(500);
    assert.equal(await db.course.count({ where: { slug: c.slug } }), 0);
    assert.equal(await db.liveSession.count({ where: { slug: l.slug } }), 0); assert.equal(deletes - before, 1);
  } finally { failAudit = false; }
});
test('failed compensation requires reconciliation and never claims success', async () => {
  failAudit = true; mode = 'cleanup';
  try { const res = await post('live-sessions', live()).expect(503); assert.match(res.body.message, /reconcile/); }
  finally { failAudit = false; mode = 'ok'; }
});
