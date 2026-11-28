import {
  CanActivate,
  ExecutionContext,
  Injectable,
  ServiceUnavailableException,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RemoteConfigService } from './remote-config.service.js';

export type ToggleableFeatureKey =
  | 'courses_enabled'
  | 'bookings_enabled'
  | 'live_classes_enabled';

export const FEATURE_FLAG_KEY = 'required_feature_flag';
export const RequireFeature = (feature: ToggleableFeatureKey) =>
  SetMetadata(FEATURE_FLAG_KEY, feature);

@Injectable()
export class FeatureFlagGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly remoteConfig: RemoteConfigService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const feature = this.reflector.getAllAndOverride<ToggleableFeatureKey | undefined>(
      FEATURE_FLAG_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (!feature) {
      return true;
    }

    const active = await this.remoteConfig.getActivePublished();
    const { maintenance, featureFlags } = active.payload;

    if (maintenance.enabled || featureFlags.maintenance_mode) {
      throw new ServiceUnavailableException({
        code: 'MAINTENANCE_MODE',
        message: maintenance.message || 'The application is currently undergoing maintenance.',
      });
    }

    if (!featureFlags[feature]) {
      throw new ServiceUnavailableException({
        code: 'FEATURE_DISABLED',
        message: 'This section is temporarily unavailable. Please check back later.',
      });
    }

    return true;
  }
}
