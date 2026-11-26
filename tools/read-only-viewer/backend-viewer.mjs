import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

const endpointNames = Object.freeze([
  'GET /api/v1/health', 'GET /api/v1/categories', 'GET /api/v1/courses',
  'GET /api/v1/courses/:courseId', 'GET /api/v1/courses/:courseId/lessons',
  'GET /api/v1/consultations', 'GET /api/v1/consultations/:serviceId',
  'GET /api/v1/consultations/:serviceId/availability',
  'GET /api/v1/live-sessions', 'GET /api/v1/live-sessions/:sessionId',
]);

export function safeHealth(value, status) {
  return {
    backend: status === 200 && value?.status === 'ok' ? 'healthy' : 'unavailable',
    postgresql: value?.database === 'up' ? 'connected' : 'unavailable',
  };
}

export function createViewer(readStatus) {
  return createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    if (!['GET', 'HEAD'].includes(req.method)) {
      res.writeHead(405, { Allow: 'GET, HEAD' }); res.end(); return;
    }
    // Exact allowlist. No arbitrary URLs, proxying, files, credentials or cookies.
    if (req.url !== '/' && req.url !== '/health') {
      res.writeHead(404); res.end(); return;
    }
    const status = readStatus();
    const healthy = status.backend === 'healthy';
    if (req.url === '/health') {
      res.writeHead(healthy ? 200 : 503, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(req.method === 'HEAD' ? undefined : JSON.stringify(status)); return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(req.method === 'HEAD' ? undefined : `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Coach Dr.Venktesh — Backend Status</title><style>body{font:17px/1.6 system-ui;margin:0;background:#fff9ed;color:#24182a}main{max-width:760px;margin:40px auto;padding:24px}h1,h2{color:#42144f}section{background:white;border:1px solid #d8a83e;border-radius:12px;padding:20px;margin:20px 0}code{overflow-wrap:anywhere}a{color:#42144f}</style><main><h1>Coach Dr.Venktesh</h1><p>Read-only backend status</p><section><h2>Health</h2><p>Backend: <strong>${healthy ? 'Healthy' : 'Unavailable'}</strong></p><p>PostgreSQL: <strong>${status.postgresql === 'connected' ? 'Connected' : 'Unavailable'}</strong></p><p>Checked: ${status.checkedAt ?? 'Not yet checked'}</p><p>Refresh this page for the latest result (checked every 10 seconds).</p><a href="/health">Health JSON</a></section><section><h2>Public API endpoint names</h2><p>Documentation only. These API routes and their data are not exposed through this viewer.</p><ul>${endpointNames.map(name => `<li><code>${name}</code></li>`).join('')}</ul></section><p>No user information, database records, authentication or payment operations are available here. Status reflects the local backend, not a production-readiness assessment.</p></main></html>`);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let state = { backend: 'unavailable', postgresql: 'unavailable', checkedAt: null };
  async function refresh() {
    try {
      // Fixed localhost target; public input never influences requests.
      const response = await fetch('http://127.0.0.1:3000/api/v1/health', {
        signal: AbortSignal.timeout(2000), redirect: 'error',
      });
      state = { ...safeHealth(await response.json(), response.status), checkedAt: new Date().toISOString() };
    } catch {
      state = { backend: 'unavailable', postgresql: 'unavailable', checkedAt: new Date().toISOString() };
    }
  }
  await refresh();
  const timer = setInterval(refresh, 10000);
  timer.unref();
  const server = createViewer(() => state);
  server.requestTimeout = 5000;
  server.headersTimeout = 5000;
  server.listen(19387, '127.0.0.1', () => console.log('Read-only viewer listening on 127.0.0.1:19387. No tunnel started.'));
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
    clearInterval(timer); server.close(); server.closeAllConnections();
  });
}
