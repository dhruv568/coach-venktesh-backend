import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizePhone } from '../src/auth/utils/phone.js';

test('normalizePhone accepts valid E.164 numbers', () => {
  assert.equal(normalizePhone('+919876543210'), '+919876543210');
  assert.equal(normalizePhone('+14155552671'), '+14155552671');
  assert.equal(normalizePhone('+447911123456'), '+447911123456');
});

test('normalizePhone formats 10-digit Indian numbers to E.164 with +91', () => {
  assert.equal(normalizePhone('9876543210'), '+919876543210');
  assert.equal(normalizePhone('6123456789'), '+916123456789');
  assert.equal(normalizePhone(' 9876543210 '), '+919876543210');
});

test('normalizePhone strips whitespace, parentheses, and dashes', () => {
  assert.equal(normalizePhone('+91 (987) 654-3210'), '+919876543210');
  assert.equal(normalizePhone('987-654-3210'), '+919876543210');
});

test('normalizePhone rejects malformed numbers', () => {
  assert.throws(() => normalizePhone(''), /Invalid phone number format/);
  assert.throws(() => normalizePhone('12345'), /Invalid phone number format/);
  assert.throws(() => normalizePhone('not-a-number'), /Invalid phone number format/);
  assert.throws(() => normalizePhone('12345678901234567890'), /Invalid phone number format/);
  assert.throws(() => normalizePhone('1234567890'), /Invalid phone number format/); // Starts with 1, not 6-9
});
