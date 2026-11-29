// Fresh local database and isolated cwd: existing .env readers never see dev data.
import { readFileSync, writeFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import pg from 'pg';
import dotenv from 'dotenv';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const runtime = new URL(dotenv.parse(readFileSync(join(root, '.env'))).DATABASE_URL);
const owner = new URL(dotenv.parse(readFileSync(join(root, '.env.migration'))).MIGRATION_DATABASE_URL);
for (const url of [runtime, owner]) {
  if (!['127.0.0.1', 'localhost'].includes(url.hostname) || !/_(dev|test)$/.test(url.pathname)) {
    throw new Error('Only local development/test connection settings are permitted');
  }
}
if (runtime.host !== owner.host || runtime.pathname !== owner.pathname ||
    runtime.username !== 'coach_api' || owner.username !== 'coach_owner') {
  throw new Error('Expected matching local coach_api/coach_owner connections');
}
const name = `regression_${randomUUID().replaceAll('-', '')}_test`;
const admin = new pg.Client({ host: owner.hostname, port: Number(owner.port || 5432),
  database: 'postgres', user: 'postgres',
  password: readFileSync(join(root, '../postgres-local/.secrets/admin-password'), 'utf8').trim(),
});
const cwd = mkdtempSync(join(root, '.test-dist/regression-'));
let created = false;
try {
  await admin.connect();
  await admin.query(`CREATE DATABASE "${name}" OWNER coach_owner`);
  created = true;
  runtime.pathname = owner.pathname = `/${name}`;
  const migration = new pg.Client({ connectionString: owner.href });
  await migration.connect();
  try {
    await migration.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC; GRANT USAGE ON SCHEMA public TO coach_api');
    const dir = join(root, 'prisma/migrations');
    for (const entry of readdirSync(dir).filter(n => /^\d/.test(n)).sort()) {
      await migration.query(readFileSync(join(dir, entry, 'migration.sql'), 'utf8'));
    }
    await migration.query('GRANT SELECT ON system_metadata TO coach_api');
  } finally { await migration.end(); }
  writeFileSync(join(cwd, '.env'), `NODE_ENV=test\nDATABASE_URL=${runtime.href}\nCORS_ALLOWED_ORIGINS=\nFIREBASE_ENABLED=false\n`);
  writeFileSync(join(cwd, '.env.migration'), `MIGRATION_DATABASE_URL=${owner.href}\n`);
  const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: runtime.href,
    FIREBASE_ENABLED: 'false', GOOGLE_APPLICATION_CREDENTIALS: '', FIREBASE_PROJECT_ID: '',
    FIREBASE_CLIENT_EMAIL: '', FIREBASE_PRIVATE_KEY: '', SMS_PROVIDER: '',
    LOCAL_REGRESSION_DATABASE: name,
  };
  const dbOnly = process.argv[2] === '--db';
  const selected = process.argv.slice(dbOnly ? 3 : 2);
  const tests = selected.length ? selected : readdirSync(join(root, '.test-dist/test'))
    .filter(n => dbOnly ? /\.integration\.js$/.test(n) : /\.(spec|e2e|integration)\.js$/.test(n));
  if (tests.some(n => !/^[\w.-]+\.(spec|e2e|integration)\.js$/.test(n))) throw new Error('Invalid test filename');
  const result = spawnSync(process.execPath, ['--test', '--test-concurrency=1',
    ...tests.map(n => join(root, '.test-dist/test', n))], { cwd, env, stdio: 'inherit', windowsHide: true });
  process.exitCode = result.status ?? 1;
} finally {
  // Only this invocation's generated database and scratch directory are removed.
  if (created) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
  await admin.end();
  rmSync(cwd, { recursive: true, force: true });
}
