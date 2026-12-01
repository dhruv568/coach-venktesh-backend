import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigService } from '@nestjs/config';
import { SmartOtpProvider } from '../src/auth/services/smart-otp.provider.js';

const root = 'https://sms-otp.myprofunnels.co.in/dev/otp/';
const config = new ConfigService({
  SMS_PROVIDER: 'myprofunnels', MYPROFUNNELS_SMS_API_KEY: 'test-only',
  MYPROFUNNELS_OTP_API_URL: root + 'send', MYPROFUNNELS_OTP_VERIFY_URL: root + 'verify',
  MYPROFUNNELS_OTP_ID: 'test-template', MYPROFUNNELS_OTP_EXPIRY: '5', MYPROFUNNELS_OTP_LENGTH: '6',
});

test('provider uses dashboard payloads and raw authorization', async () => {
  const provider = new SmartOtpProvider(config, async (url, options) => {
    assert.equal(new Headers(options?.headers).get('Authorization'), 'test-only');
    const payload = JSON.parse(String(options?.body));
    if (url === root + 'send') {
      assert.deepEqual(payload, { mobile: '9000000000', otp_id: 'test-template', otp_expiry: 5, otp_length: 6 });
    } else {
      assert.equal(url, root + 'verify');
      assert.deepEqual(payload, { mobile: '9000000000', otp: '012345' });
    }
    return Response.json({ return: true, status_code: 200, request_id: 'test-id' });
  });
  assert.equal(await provider.send('+919000000000'), 'test-id');
  await provider.verify('+919000000000', '012345');
});

test('malformed, rejected and inconsistent provider responses fail closed', async () => {
  for (const response of [new Response('invalid'), Response.json({ return: 'true', status_code: 200 }),
    Response.json({ return: true, status_code: 400 }), Response.json({ return: true, status_code: 200 }, { status: 404 })]) {
    const provider = new SmartOtpProvider(config, async () => response);
    await assert.rejects(provider.verify('+919000000000', '012345'));
  }
});

test('wrong/expired OTP responses map to UnauthorizedException (401) while gateway 401/403 map to 503', async () => {
  for (const res of [
    Response.json({ return: false, status_code: 200, message: 'Invalid OTP' }),
    Response.json({ return: false, status_code: 200, message: 'OTP expired' }),
    Response.json({ return: false, message: 'OTP mismatch' }, { status: 400 }),
  ]) {
    const provider = new SmartOtpProvider(config, async () => res);
    await assert.rejects(provider.verify('+919000000000', '012345'), (err: { getStatus?: () => number }) => err.getStatus?.() === 401);
  }
  for (const gatewayErr of [
    Response.json({ message: 'Unauthorized' }, { status: 401 }),
    Response.json({ message: 'Forbidden' }, { status: 403 }),
    Response.json({ return: false, status_code: 200, message: 'Invalid API key' }),
  ]) {
    const provider = new SmartOtpProvider(config, async () => gatewayErr);
    await assert.rejects(provider.verify('+919000000000', '012345'), (err: { getStatus?: () => number }) => err.getStatus?.() === 503);
  }
});
