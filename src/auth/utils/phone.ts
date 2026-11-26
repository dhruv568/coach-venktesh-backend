import { BadRequestException } from '@nestjs/common';

const E164_REGEX = /^\+[1-9]\d{7,14}$/;
const INDIAN_10_DIGIT_REGEX = /^[6-9]\d{9}$/;

export function normalizePhone(raw: string): string {
  const cleaned = raw.trim().replace(/[\s\-()]/g, '');
  if (E164_REGEX.test(cleaned)) {
    return cleaned;
  }
  if (INDIAN_10_DIGIT_REGEX.test(cleaned)) {
    return `+91${cleaned}`;
  }
  throw new BadRequestException('Invalid phone number format. Provide a valid E.164 phone number.');
}
