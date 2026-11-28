import { Global, Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { DatabaseModule } from '../database/database.module.js';
import { AuditService } from '../admin/audit.service.js';
import { RemoteConfigService } from './remote-config.service.js';
import { FeatureFlagGuard } from './feature-flag.guard.js';
import {
  AdminRemoteConfigController,
  PublicAppConfigController,
} from './remote-config.controller.js';

@Global()
@Module({
  imports: [DatabaseModule, AuthModule],
  controllers: [PublicAppConfigController, AdminRemoteConfigController],
  providers: [AuditService, RemoteConfigService, FeatureFlagGuard],
  exports: [AuditService, RemoteConfigService, FeatureFlagGuard],
})
export class RemoteConfigModule {}
