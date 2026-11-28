import { Global, Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import { MUX_CLIENT_FACTORY, MuxService } from './mux.service.js';
import { MuxWebhookController } from './mux-webhook.controller.js';

@Global()
@Module({
  imports: [DatabaseModule],
  controllers: [MuxWebhookController],
  providers: [
    { provide: MUX_CLIENT_FACTORY, useValue: undefined },
    MuxService,
  ],
  exports: [MuxService],
})
export class MuxModule {}
