import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AvailabilityService } from '../src/bookings/availability.service.js';
import type { PrismaService } from '../src/database/prisma.service.js';

test('AvailabilityService correctly maps UTC to Kolkata date parts', () => {
  const service = new AvailabilityService(null as unknown as PrismaService);
  // 2026-11-22T03:30:00.000Z is 2026-11-22 09:00:00 in Asia/Kolkata (+5:30)
  const utcDate = new Date('2026-11-22T03:30:00.000Z');
  const parts = service.toKolkataDateParts(utcDate);
  assert.equal(parts.year, 2026);
  assert.equal(parts.month, 10); // November is 10
  assert.equal(parts.day, 22);
  assert.equal(parts.dayOfWeek, 0); // Sunday
});

test('AvailabilityService correctly constructs UTC instant from Kolkata date and time', () => {
  const service = new AvailabilityService(null as unknown as PrismaService);
  // 2026-11-22 at 09:00 IST should be 2026-11-22T03:30:00.000Z UTC
  const utc = service.fromKolkataTime(2026, 10, 22, '09:00');
  assert.equal(utc.toISOString(), '2026-11-22T03:30:00.000Z');

  // 2026-11-22 at 18:30 IST should be 2026-11-22T13:00:00.000Z UTC
  const utcEvening = service.fromKolkataTime(2026, 10, 22, '18:30');
  assert.equal(utcEvening.toISOString(), '2026-11-22T13:00:00.000Z');
});

test('AvailabilityService rejects malformed time string', () => {
  const service = new AvailabilityService(null as unknown as PrismaService);
  assert.throws(() => service.fromKolkataTime(2026, 10, 22, 'invalid'), /Malformed time string/);
});
