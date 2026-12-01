import { BadRequestException, Controller, Headers, HttpCode, Post, Req } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { ZoomService } from './zoom.service.js';

@Controller('webhooks')
export class ZoomWebhookController {
  constructor(private readonly zoom: ZoomService) {}

  @Post('zoom')
  @HttpCode(200)
  handleWebhook(
    @Req() req: RawBodyRequest<Request>,
    @Headers() headers: Record<string, string | string[] | undefined>,
  ) {
    if (!req.rawBody || req.rawBody.length === 0) {
      throw new BadRequestException('Raw request body is required for Zoom webhook verification');
    }
    const requestId = (req.res?.locals['requestId'] as string | undefined) ?? 'zoom-webhook';
    return this.zoom.handleWebhook(req.rawBody, headers, requestId);
  }
}
