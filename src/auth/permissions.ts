import { createHash } from 'node:crypto';
import type { UserRole } from '../generated/prisma/client.js';

export const ADMIN_PERMISSIONS = [
  'dashboard:read',
  'users:read',
  'users:suspend',
  'users:revoke_sessions',
  'users:manage_roles',
  'courses:read',
  'courses:write',
  'courses:archive',
  'bookings:read',
  'bookings:write',
  'live_sessions:read',
  'live_sessions:write',
  'live_sessions:host_start',
  'payments:read',
  'diagnostics:read',
  'troubleshooting:repair',
  'remote_config:read',
  'remote_config:write',
  'remote_config:publish',
  'app_updates:write',
  'audit_logs:read',
  'notifications:read',
  'notifications:send',
  'chat:read',
  'chat:reply',
  'chat:moderate',
] as const;

export type AdminPermission = (typeof ADMIN_PERMISSIONS)[number];

/**
 * Hard server-side permission ceiling per role. Database rows in role_permissions
 * cannot grant permissions outside this ceiling, preventing DB-tampering escalation.
 */
export const ROLE_PERMISSION_CEILING: Record<UserRole, ReadonlySet<AdminPermission>> = {
  USER: new Set<AdminPermission>(),
  ADMIN: new Set<AdminPermission>([
    'dashboard:read',
    'users:read',
    'courses:read',
    'courses:write',
    'bookings:read',
    'bookings:write',
    'live_sessions:read',
    'live_sessions:write',
    'payments:read',
    'diagnostics:read',
    'notifications:read',
  ]),
  SUPER_ADMIN: new Set<AdminPermission>(ADMIN_PERMISSIONS),
};

export function maskPhone(phone: string): string {
  const trimmed = phone.trim();
  if (trimmed.length <= 4) return '••••';
  const prefix = trimmed.startsWith('+') ? trimmed.slice(0, Math.min(3, trimmed.length - 4)) : '';
  const suffix = trimmed.slice(-4);
  return `${prefix}•••••${suffix}`;
}

export function maskEmail(email: string | null | undefined): string | null {
  if (!email) return null;
  const atIndex = email.indexOf('@');
  if (atIndex <= 1) return '***';
  const local = email.slice(0, atIndex);
  const domain = email.slice(atIndex + 1);
  return `${local[0]}***@${domain}`;
}

export function hashPhoneForLookup(phone: string): string {
  return createHash('sha256').update(phone.trim()).digest('hex');
}
