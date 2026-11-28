import { Global, Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import { NotificationHooksService } from './notification-hooks.service.js';

@Global()
@Module({
  imports: [DatabaseModule],
  providers: [NotificationHooksService],
  exports: [NotificationHooksService],
})
export class NotificationsModule {}
