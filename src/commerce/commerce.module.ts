import { StoreNotificationsController } from './store-notifications.controller.js';
import { PlatformStoreVerifier } from './platform-store-verifier.js';
import { CommerceAdminController } from './commerce-admin.controller.js';
import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { CommerceService } from './commerce.service.js';
import { CommerceController } from './commerce.controller.js';
import { StoreVerifier } from './store-verifier.js';
@Module({ imports: [DatabaseModule, AuthModule, NotificationsModule], controllers: [CommerceController, CommerceAdminController, StoreNotificationsController], providers: [CommerceService, PlatformStoreVerifier, { provide: StoreVerifier, useExisting: PlatformStoreVerifier }] })
export class CommerceModule {}
