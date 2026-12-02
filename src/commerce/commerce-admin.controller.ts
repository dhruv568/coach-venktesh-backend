import { CommerceService } from './commerce.service.js';
import { BadRequestException, Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, Res, UseGuards, NotFoundException } from '@nestjs/common';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min } from 'class-validator';
import { Type } from 'class-transformer';
import type { Response } from 'express';
import { AuthGuard } from '../auth/guards/auth.guard.js';
import { RolesGuard } from '../auth/guards/roles.guard.js';
import { Roles } from '../auth/decorators/roles.decorator.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { PrismaService } from '../database/prisma.service.js';
import type { User, Prisma } from '../generated/prisma/client.js';
import { receiptPdf } from './receipt.js';
import { computeOrderPaymentStatus } from '../payments/payment-status.js';
class ProductDto {
  @IsIn(['NON_CONSUMABLE', 'CONSUMABLE']) purchaseKind!: string;
  @IsIn(['apple', 'google-play']) provider!: string;
  @Matches(/^[A-Za-z0-9._-]{1,200}$/) productId!: string;
  @IsOptional() @IsUUID() courseId?: string;
  @IsOptional() @IsUUID() liveSessionId?: string;
  @IsInt() @Min(1) @Max(2147483647) amountMinor!: number;
  @IsIn(['INR', 'USD', 'EUR', 'GBP', 'CAD', 'AUD', 'SGD']) currency!: string;
  @IsBoolean() active!: boolean;
}
class LedgerQuery {
  @IsOptional() @IsString() @MaxLength(100) search?: string;
  @IsOptional() @IsIn(['COURSE', 'LIVE_SESSION', 'BOOKING']) purpose?: 'COURSE' | 'LIVE_SESSION' | 'BOOKING';
  @IsOptional() @IsIn(['PENDING', 'FAILED', 'CAPTURED', 'RECONCILIATION_REQUIRED']) status?: 'PENDING' | 'FAILED' | 'CAPTURED' | 'RECONCILIATION_REQUIRED';
  @Type(() => Number) @IsInt() @Min(1) @Max(100000) page = 1;
}
@Controller('admin/commerce')
@UseGuards(AuthGuard, RolesGuard)
@Roles('SUPER_ADMIN')
export class CommerceAdminController {
  constructor(private readonly db: PrismaService, private readonly commerce: CommerceService) {}
  @Get('products') products() { return this.db.billingProduct.findMany({ include: { course: { select: { title: true } }, liveSession: { select: { title: true } } }, take: 500 }); }
  @Post('products') async save(@CurrentUser() actor: User, @Body() dto: ProductDto) {
    if (Boolean(dto.courseId) === Boolean(dto.liveSessionId)) throw new BadRequestException('Select exactly one course or live class');
    return this.db.$transaction(async tx => {
      const existing = await tx.billingProduct.findUnique({ where: { provider_productId: { provider: dto.provider, productId: dto.productId } } });
      if (existing && (existing.courseId !== (dto.courseId ?? null) || existing.liveSessionId !== (dto.liveSessionId ?? null) || existing.purchaseKind !== dto.purchaseKind)) throw new BadRequestException('Store product cannot be reassigned to another item');
      const result = await tx.billingProduct.upsert({ where: { provider_productId: { provider: dto.provider, productId: dto.productId } }, create: dto, update: { amountMinor: dto.amountMinor, currency: dto.currency, active: dto.active } });
      await tx.adminAuditLog.create({ data: { actorUserId: actor.id, actorRole: actor.role, actionType: 'BILLING_PRODUCT_CONFIGURED', targetResource: 'BillingProduct', targetId: result.id, result: 'SUCCESS', requestId: result.id, updatedValues: { active: dto.active, amountMinor: dto.amountMinor, currency: dto.currency } } });
      return result;
    });
  }
  @Get('orders') async orders(@Query() q: LedgerQuery) {
    const where: Prisma.PaymentOrderWhereInput = { purpose: q.purpose, status: q.status,
      ...(q.search ? { OR: [{ titleSnapshot: { contains: q.search, mode: 'insensitive' } }, { receipt: { number: { contains: q.search, mode: 'insensitive' } } }, { transactions: { some: { providerPaymentId: { contains: q.search, mode: 'insensitive' } } } }] } : {}) };
    const [rawItems, total] = await Promise.all([
      this.db.paymentOrder.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (q.page - 1) * 25,
        take: 25,
        include: {
          receipt: true,
          reservation: true,
          course: { select: { title: true } },
          liveSession: { select: { title: true } },
          booking: { select: { status: true, expiresAt: true, service: { select: { title: true } } } },
          transactions: { include: { refunds: true } },
        },
      }),
      this.db.paymentOrder.count({ where }),
    ]);
    const now = new Date();
    const items = rawItems.map(o => ({
      ...o,
      titleSnapshot: o.titleSnapshot ?? o.course?.title ?? o.liveSession?.title ?? o.booking?.service?.title ?? null,
      paymentStatus: computeOrderPaymentStatus(o, now),
    }));
    return { items, total, page: q.page };
  }
  @Get('metrics') async metrics() {
    const verified = {
      status: 'CAPTURED' as const,
      verifiedAt: { not: null },
      fulfilledAt: { not: null },
      transactions: { none: { refunds: { some: { status: 'PROCESSED' } } } },
    };
    const [coursePurchases, enrollments, bookings, pendingVerification, revenue, sessions, enrolledStudents] = await Promise.all([
      this.db.paymentOrder.count({ where: { ...verified, purpose: 'COURSE' } }),
      this.db.enrollment.count({ where: { enrollmentStatus: 'ACTIVE', OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] } }),
      this.db.liveSessionRegistration.count({ where: { status: 'REGISTERED' } }),
      this.db.paymentOrder.count({ where: { status: 'PENDING', cancelledAt: null } }),
      this.db.paymentOrder.groupBy({ by: ['purpose', 'currency'], where: verified, _sum: { amountMinor: true }, _count: true }),
      this.db.liveSession.findMany({ where: { sessionStatus: { in: ['SCHEDULED', 'LIVE'] } }, select: { id: true, title: true, capacity: true, _count: { select: { registrations: { where: { status: 'REGISTERED' } }, reservations: { where: { status: 'RESERVED', expiresAt: { gt: new Date() } } } } } } }),
      this.db.user.count({ where: { enrollments: { some: { enrollmentStatus: 'ACTIVE', OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] } } } }),
    ]);
    return { coursePurchases, enrollments, enrolledStudents, bookings, pendingVerification, revenue, sessions: sessions.map(s => ({ id: s.id, title: s.title, capacity: s.capacity, confirmed: s._count.registrations, reserved: s._count.reservations, available: Math.max(0, s.capacity - s._count.registrations - s._count.reservations) })) };
  }
  @Get('orders/:id/receipt.pdf') async receipt(@Param('id', ParseUUIDPipe) id: string, @Res() res: Response) {
    await this.commerce.ensureReceipt(id);
    const order = await this.db.paymentOrder.findUnique({
      where: { id },
      include: {
        receipt: true,
        reservation: true,
        booking: { select: { status: true, expiresAt: true } },
        transactions: { include: { refunds: true } },
      },
    });
    if (!order?.receipt) throw new NotFoundException();
    const paymentStatus = computeOrderPaymentStatus(order);
    res.setHeader('Content-Type', 'application/pdf'); res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Disposition', `attachment; filename="${order.receipt.number}.pdf"`);
    res.send(await receiptPdf(order.receipt, paymentStatus));
  }
}
