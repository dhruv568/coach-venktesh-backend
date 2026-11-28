import { SetMetadata } from '@nestjs/common';
import type { AdminPermission } from '../permissions.js';

export const PERMISSIONS_KEY = 'admin_permissions';
export const RequirePermissions = (...permissions: AdminPermission[]) =>
  SetMetadata(PERMISSIONS_KEY, permissions);
