import { Global, Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { DatabaseModule } from '../database/database.module.js';
import { AuditService } from '../admin/audit.service.js';
import { FIREBASE_MESSAGING_TRANSPORT, FirebaseAdminService } from './firebase-admin.service.js';
import { NotificationDevicesService } from './notification-devices.service.js';
import { NotificationDispatcherService } from './notification-dispatcher.service.js';
import { NotificationHooksService } from './notification-hooks.service.js';
import { NotificationsController } from './notifications.controller.js';

@Global()
@Module({
  imports: [DatabaseModule, AuthModule],
  controllers: [NotificationsController],
  providers: [
    { provide: FIREBASE_MESSAGING_TRANSPORT, useValue: null },
    AuditService,
    FirebaseAdminService,
    NotificationDevicesService,
    NotificationDispatcherService,
    NotificationHooksService,
  ],
  exports: [
    FirebaseAdminService,
    NotificationDevicesService,
    NotificationDispatcherService,
    NotificationHooksService,
  ],
})
export class NotificationsModule {}
