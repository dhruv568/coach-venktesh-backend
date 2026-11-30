import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, Res, UseGuards, NotFoundException } from '@nestjs/common';
import type { Response } from 'express';
import { IsUUID, IsString, MaxLength, MinLength, Matches, IsOptional, IsIn } from 'class-validator';
import { AuthGuard } from '../auth/guards/auth.guard.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import type { User } from '../generated/prisma/client.js';
import { CommerceService } from './commerce.service.js';
import { receiptPdf } from './receipt.js';
class CreatePurchase {
  @IsUUID() billingProductId!: string;
  @Matches(/^[a-zA-Z0-9_-]{8,128}$/) idempotencyKey!: string;
}
class VerifyPurchase {
  @IsString() @MinLength(1) @MaxLength(30000) proof!: string;
}
class RestorePurchase extends VerifyPurchase {
  @IsIn(['apple', 'google-play']) store!: 'apple' | 'google-play';
}
class ProductsQuery {
  @IsOptional() @IsUUID() courseId?: string;
  @IsOptional() @IsUUID() liveSessionId?: string;
}
@Controller('commerce')
@UseGuards(AuthGuard)
export class CommerceController {
  constructor(private readonly commerce: CommerceService) {}
  @Get('products') products(@Query() q: ProductsQuery) { return this.commerce.products(q.courseId, q.liveSessionId); }
  @Get('live/:id/availability') availability(@Param('id', ParseUUIDPipe) id: string) { return this.commerce.availability(id); }
  @Post('restore') restore(@CurrentUser() user: User, @Body() dto: RestorePurchase) { return this.commerce.restore(user.id, dto.store, dto.proof); }
  @Get('orders') history(@CurrentUser() user: User) { return this.commerce.history(user.id); }
  @Post('orders') create(@CurrentUser() user: User, @Body() dto: CreatePurchase) { return this.commerce.create(user.id, dto.billingProductId, dto.idempotencyKey); }
  @Get('orders/:id') get(@CurrentUser() user: User, @Param('id', ParseUUIDPipe) id: string) { return this.commerce.get(user.id, id); }
  @Post('orders/:id/verify') verify(@CurrentUser() user: User, @Param('id', ParseUUIDPipe) id: string, @Body() dto: VerifyPurchase) { return this.commerce.verify(user.id, id, dto.proof); }
  @Post('orders/:id/cancel') cancel(@CurrentUser() user: User, @Param('id', ParseUUIDPipe) id: string) { return this.commerce.cancel(user.id, id); }
  @Get('orders/:id/receipt.pdf') async receipt(@CurrentUser() user: User, @Param('id', ParseUUIDPipe) id: string, @Res() res: Response) {
    const order = await this.commerce.get(user.id, id);
    if (!order.receipt) throw new NotFoundException('Verified receipt not available');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Disposition', `attachment; filename="${order.receipt.number}.pdf"`);
    res.send(await receiptPdf(order.receipt, order.paymentStatus));
  }
}
