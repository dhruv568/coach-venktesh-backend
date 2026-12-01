import { Global, Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import {
  ZOOM_CLOCK,
  ZOOM_HTTP_TRANSPORT,
  ZOOM_REQUEST_TIMEOUT_MS,
  ZOOM_WEBHOOK_ACK_DEADLINE_MS,
  ZoomService,
} from './zoom.service.js';
import { ZoomWebhookController } from './zoom-webhook.controller.js';

@Global()
@Module({
  imports: [DatabaseModule],
  controllers: [ZoomWebhookController],
  providers: [
    { provide: ZOOM_HTTP_TRANSPORT, useValue: undefined },
    { provide: ZOOM_CLOCK, useValue: undefined },
    { provide: ZOOM_REQUEST_TIMEOUT_MS, useValue: undefined },
    { provide: ZOOM_WEBHOOK_ACK_DEADLINE_MS, useValue: undefined },
    ZoomService,
  ],
  exports: [ZoomService],
})
export class ZoomModule {}
