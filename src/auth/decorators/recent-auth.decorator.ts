import { SetMetadata } from '@nestjs/common';

export const RECENT_AUTH_KEY = 'require_recent_auth';

export interface RecentAuthOptions {
  requireConfirmationHeader?: boolean;
}

export const RequireRecentAuth = (options: RecentAuthOptions = {}) =>
  SetMetadata(RECENT_AUTH_KEY, options);
