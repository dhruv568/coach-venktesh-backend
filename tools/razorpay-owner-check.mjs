import { readFileSync } from 'node:fs';
import { parse } from 'dotenv';

// Offline by default. The only network operation is a GET to a fixed HTTPS origin.
async function main() {
  const args = process.argv.slice(2);
  const online = args.length === 1 && args[0] === '--owner-read-only';
  if (args.length && !online) throw new Error();
  const env = parse(readFileSync(new URL('../.env', import.meta.url)));
  const id = env.RAZORPAY_KEY_ID ?? '';
  const secret = env.RAZORPAY_KEY_SECRET ?? '';
  if (!/^rzp_(test|live)_[a-zA-Z0-9]+$/.test(id) || !secret.trim() || secret !== secret.trim()) {
    console.error('Credential configuration incomplete or malformed.');
    process.exitCode = 1;
    return;
  }
  if (!online) {
    console.log('Credential format accepted locally. No authentication attempted.');
    return;
  }
  const response = await fetch('https://api.razorpay.com/v1/orders?count=1', {
    method: 'GET', redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { Authorization: 'Basic ' + Buffer.from(id + ':' + secret).toString('base64') },
  });
  await response.body?.cancel();
  console.log('Razorpay orders read check: HTTP ' + response.status);
  if (response.status !== 200) process.exitCode = 1;
}
main().catch(() => { console.error('Read check did not complete. No credentials or response data logged.'); process.exitCode = 1; });
