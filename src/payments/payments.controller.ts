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
  UseGuards,
} from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { IsUUID, Matches } from 'class-validator';
import { AuthGuard } from '../auth/guards/auth.guard.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import type { User } from '../generated/prisma/client.js';
import { PaymentsService } from './payments.service.js';

class CreateOrder {
  @IsUUID()
  bookingId!: string;

  @Matches(/^[a-zA-Z0-9_-]{8,128}$/)
  idempotencyKey!: string;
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
}

@Controller('payments/orders')
@UseGuards(AuthGuard)
export class PaymentsController {
  constructor(private payments: PaymentsService) {}

  @Post()
  create(@CurrentUser() user: User, @Body() input: CreateOrder) {
    return this.payments.create(user.id, input.bookingId, input.idempotencyKey);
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
