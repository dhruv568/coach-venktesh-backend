import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createViewer, safeHealth } from './backend-viewer.mjs';

test('health projection drops all raw backend fields', () => {
  assert.deepEqual(safeHealth({ status: 'ok', database: 'up', password: 'hidden', environment: 'development' }, 200),
    { backend: 'healthy', postgresql: 'connected' });
  assert.equal(safeHealth({}, 503).backend, 'unavailable');
});

test('viewer allows only page and projected health; all API paths and mutations fail closed', async () => {
  let state = { backend: 'healthy', postgresql: 'connected', checkedAt: '2026-11-23T00:00:00Z' };
  const server = createViewer(() => state);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const page = await fetch(base);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Documentation only/);
    assert.equal((await fetch(`${base}/health`)).status, 200);
    for (const path of ['/api/v1/health', '/api/v1/profile', '/api/v1/courses', '/.env', '/health?url=http://localhost:5432']) {
      assert.equal((await fetch(base + path)).status, 404);
    }
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
      assert.equal((await fetch(`${base}/health`, { method })).status, 405);
    }
    assert.equal(await (await fetch(base, { method: 'HEAD' })).text(), '');
    state = { ...state, backend: 'unavailable', postgresql: 'unavailable' };
    assert.equal((await fetch(`${base}/health`)).status, 503);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});
