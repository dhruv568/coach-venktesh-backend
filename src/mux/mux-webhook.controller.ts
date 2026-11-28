import { BadRequestException, Controller, Headers, HttpCode, Post, Req } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { MuxService } from './mux.service.js';

@Controller('webhooks')
export class MuxWebhookController {
  constructor(private readonly mux: MuxService) {}

  @Post('mux')
  @HttpCode(200)
  handleWebhook(
    @Req() req: RawBodyRequest<Request>,
    @Headers() headers: Record<string, string | string[] | undefined>,
  ) {
    if (!req.rawBody) {
      throw new BadRequestException('Raw request body is required for webhook verification');
    }
    return this.mux.handleWebhook(req.rawBody, headers);
  }
}
