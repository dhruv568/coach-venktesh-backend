import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('invalid startup exits nonzero without credentials or stack traces', async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/main.js', import.meta.url))], { env: { ...process.env, NODE_ENV: 'test', DATABASE_URL: 'SECRET_MARKER', PORT: '3000', CORS_ALLOWED_ORIGINS: '' }, windowsHide: true });
  let output = '';
  child.stdout.on('data', (data: Buffer) => { output += data.toString(); });
  child.stderr.on('data', (data: Buffer) => { output += data.toString(); });
  const code = await new Promise<number | null>((resolve, reject) => { child.on('close', resolve); child.on('error', reject); });
  assert.equal(code, 1);
  assert.match(output, /Startup failed/);
  assert.doesNotMatch(output, /SECRET_MARKER|at bootstrap|DATABASE_URL=/);
});
