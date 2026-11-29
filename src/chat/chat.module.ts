import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { DatabaseModule } from '../database/database.module.js';
import { AuditService } from '../admin/audit.service.js';
import { defaultMediaStorageProvider } from '../common/media-storage.js';
import { AdminChatController } from './admin-chat.controller.js';
import { CHAT_MEDIA_STORAGE_PROVIDER, ChatAttachmentsService } from './chat-attachments.service.js';
import { ChatController } from './chat.controller.js';
import { ChatGateway } from './chat.gateway.js';
import { ChatRealtimePublisher } from './chat-realtime.publisher.js';
import { ChatService } from './chat.service.js';

@Module({
  imports: [DatabaseModule, AuthModule],
  controllers: [ChatController, AdminChatController],
  providers: [
    AuditService,
    { provide: CHAT_MEDIA_STORAGE_PROVIDER, useValue: defaultMediaStorageProvider },
    ChatAttachmentsService,
    ChatRealtimePublisher,
    ChatService,
    ChatGateway,
  ],
  exports: [ChatService, ChatRealtimePublisher, ChatAttachmentsService],
})
export class ChatModule {}
