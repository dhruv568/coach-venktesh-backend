import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request, Response } from 'express';
import { IsIn, IsOptional, IsUUID, Matches } from 'class-validator';
import { AuthGuard } from '../auth/guards/auth.guard.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import type { User } from '../generated/prisma/client.js';
import { PaymentsService } from './payments.service.js';

class CreateOrder {
  @IsOptional()
  @IsIn(['BOOKING', 'COURSE', 'LIVE_SESSION'])
  purpose?: 'BOOKING' | 'COURSE' | 'LIVE_SESSION';

  @IsOptional()
  @IsUUID()
  bookingId?: string;

  @IsOptional()
  @IsUUID()
  courseId?: string;

  @IsOptional()
  @IsUUID()
  liveSessionId?: string;

  @Matches(/^[a-zA-Z0-9_-]{8,128}$/)
  idempotencyKey!: string;

  @IsOptional()
  @IsIn(['direct_apk', 'google_play', 'app_store'])
  distributionChannel?: 'direct_apk' | 'google_play' | 'app_store';
}

class VerifyOrder {
  @Matches(/^pay_[a-zA-Z0-9]{1,64}$/)
  paymentId!: string;

  @Matches(/^[a-f0-9]{64}$/)
  signature!: string;
}

@Controller('payments')
@UseGuards(AuthGuard)
export class PaymentsStatusController {
  constructor(private readonly payments: PaymentsService) {}

  @Get('status')
  status() {
    return this.payments.getGatewayStatus();
  }

  @Get('capabilities')
  capabilities() {
    return this.payments.getCapabilities();
  }
}

@Controller('payments/orders')
@UseGuards(AuthGuard)
export class PaymentsController {
  constructor(private payments: PaymentsService) {}

  @Post()
  create(@CurrentUser() user: User, @Body() input: CreateOrder) {
    return this.payments.create(user.id, input);
  }

  @Get()
  history(@CurrentUser() user: User) {
    return this.payments.history(user.id);
  }

  @Get(':id')
  get(@CurrentUser() user: User, @Param('id', ParseUUIDPipe) id: string) {
    return this.payments.get(user.id, id);
  }

  @Post(':id/verify')
  verify(
    @CurrentUser() user: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: VerifyOrder,
  ) {
    return this.payments.verify(user.id, id, input.paymentId, input.signature);
  }

  @Post(':id/cancel')
  cancel(@CurrentUser() user: User, @Param('id', ParseUUIDPipe) id: string) {
    return this.payments.cancel(user.id, id);
  }

  @Get(':id/receipt.pdf')
  async receipt(
    @CurrentUser() user: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Res() res: Response,
  ) {
    const { number, pdf } = await this.payments.receiptPdfBuffer(user.id, id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Disposition', `attachment; filename="${number}.pdf"`);
    res.send(pdf);
  }
}

@Controller('payments/webhooks')
export class PaymentsWebhookController {
  constructor(private payments: PaymentsService) {}

  @Post('razorpay')
  @HttpCode(200)
  handle(
    @Req() req: RawBodyRequest<Request>,
    @Headers('x-razorpay-signature') sig?: string,
    @Headers('x-razorpay-event-id') id?: string,
  ) {
    if (!req.rawBody || req.rawBody.length === 0) throw new BadRequestException();
    return this.payments.webhook(req.rawBody, sig ?? '', id);
  }
}
