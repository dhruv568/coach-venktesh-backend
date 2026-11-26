import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
for (const [environment, optIn] of [['production', 'true'], ['development', 'false']]) {
  test(`sample seed refuses ${environment} with opt-in ${optIn}`, async () => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../src/database/sample-seed.js', import.meta.url))], { env: { ...process.env, NODE_ENV: environment!, SEED_SAMPLE_DATA: optIn! }, windowsHide: true });
    let output = '';
    child.stdout.on('data', (data: Buffer) => { output += data.toString(); });
    child.stderr.on('data', (data: Buffer) => { output += data.toString(); });
    const code = await new Promise<number | null>((resolve, reject) => { child.on('close', resolve); child.on('error', reject); });
    assert.equal(code, 1);
    assert.match(output, /Sample seeding failed/);
    assert.doesNotMatch(output, /postgresql:\/\//);
  });
}
