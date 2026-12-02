import { ConfigService } from '@nestjs/config';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../database/prisma.service.js';
import { StoreVerifier, type Store } from './store-verifier.js';
import { NotificationHooksService } from '../notifications/notification-hooks.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import {
  computeOrderPaymentStatus,
  createPurchaseReceiptIfMissing,
} from '../payments/payment-status.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class CommerceService {
  constructor(private readonly db: PrismaService, private readonly verifier: StoreVerifier,
    private readonly notifications: NotificationHooksService, @Optional() private readonly config?: ConfigService) {}

  async availability(sessionId: string) {
    const session = await this.db.liveSession.findFirst({ where: { id: sessionId, publicationStatus: 'PUBLISHED' },
      select: { id: true, title: true, startAt: true, endAt: true, timezone: true, capacity: true, sessionStatus: true } });
    if (!session) throw new NotFoundException();
    const [confirmed, reserved] = await Promise.all([
      this.db.liveSessionRegistration.count({ where: { sessionId, status: 'REGISTERED' } }),
      this.db.seatReservation.count({ where: { sessionId, status: 'RESERVED', expiresAt: { gt: new Date() } } }),
    ]);
    return { ...session, confirmed, reserved, available: Math.max(0, session.capacity - confirmed - reserved), serverTime: new Date() };
  }
  async products(courseId?: string, liveSessionId?: string) {
    if ((!courseId && !liveSessionId) || (courseId && liveSessionId)) throw new BadRequestException();
    const products = await this.db.billingProduct.findMany({ include: { course: true, liveSession: true }, where: { active: true, ...(courseId ? { courseId, course: { publicationStatus: 'PUBLISHED' } } : { liveSessionId, liveSession: { publicationStatus: 'PUBLISHED', sessionStatus: 'SCHEDULED', startAt: { gt: new Date() } } }) } });
    return products.map(({ course, liveSession, ...p }) => {
      const item = course ?? liveSession;
      const validPrice = item && ['INR', 'USD', 'EUR', 'GBP', 'CAD', 'AUD', 'SGD'].includes(p.currency) && p.amountMinor > 0 && p.amountMinor === item.priceMinor && p.currency === item.currency;
      const validKind = !(p.liveSessionId || course?.validityDays) || p.purchaseKind === 'CONSUMABLE';
      const checkoutUnavailableReason = !this.verifier.isAvailable(p.provider as Store) ? 'STORE_NOT_CONFIGURED'
        : !validPrice ? 'PRICE_CONFIGURATION' : !validKind ? 'PRODUCT_TYPE_CONFIGURATION'
          : liveSession && liveSession.accessType !== 'PAID' ? 'ITEM_UNAVAILABLE' : null;
      return { ...p, checkoutAvailable: checkoutUnavailableReason === null, checkoutUnavailableReason };
    });
  }
  async create(userId: string, productId: string, key: string) {
    return this.db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`commerce:${userId}`}, 0))`;
      const prior = await tx.paymentOrder.findUnique({ where: { userId_idempotencyKey: { userId, idempotencyKey: key } }, include: { reservation: true, billingProduct: true } });
      if (prior) {
        if (prior.billingProductId !== productId) throw new ConflictException('Idempotency key already used');
        return prior;
      }
      const product = await tx.billingProduct.findUnique({ where: { id: productId }, include: { course: true, liveSession: true } });
      if (!product?.active || !['apple', 'google-play'].includes(product.provider)) throw new BadRequestException('Billing product unavailable');
      if (!this.verifier.isAvailable(product.provider as Store)) throw new ServiceUnavailableException('Store checkout is not configured');
      const item = product.course ?? product.liveSession;
      if (!item || item.publicationStatus !== 'PUBLISHED' || !['INR', 'USD', 'EUR', 'GBP', 'CAD', 'AUD', 'SGD'].includes(product.currency) || product.amountMinor <= 0 || product.amountMinor !== item.priceMinor || product.currency !== item.currency) throw new BadRequestException('Price configuration requires review');
      if (product.courseId) {
        const enrollment = await tx.enrollment.findUnique({ where: { userId_courseId: { userId, courseId: product.courseId } } });
        if (enrollment?.enrollmentStatus === 'ACTIVE' && (!enrollment.expiresAt || enrollment.expiresAt > new Date())) throw new ConflictException('Course already owned');
      }
      if ((product.liveSessionId || product.course?.validityDays) && product.purchaseKind !== 'CONSUMABLE') throw new BadRequestException('Time-limited access requires a consumable product');
      const session = product.liveSession;
      if (session) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('live_session_register_' || ${session.id}))`;
        // Re-read after lock: cancellation, schedule and capacity may have changed.
        const current = await tx.liveSession.findUniqueOrThrow({ where: { id: session.id } });
        if (current.accessType !== 'PAID' || current.sessionStatus !== 'SCHEDULED' || current.startAt <= new Date()) throw new ConflictException('Class unavailable');
        const existing = await tx.liveSessionRegistration.findUnique({ where: { userId_sessionId: { userId, sessionId: session.id } } });
        if (existing?.status === 'REGISTERED') throw new ConflictException('Class already booked');
        const confirmed = await tx.liveSessionRegistration.count({ where: { sessionId: session.id, status: 'REGISTERED' } });
        const reserved = await tx.seatReservation.count({ where: { sessionId: session.id, status: 'RESERVED', expiresAt: { gt: new Date() } } });
        if (confirmed + reserved >= current.capacity) throw new ConflictException('Class fully booked');
      }
      const duplicate = await tx.paymentOrder.findFirst({ where: { userId, courseId: product.courseId, liveSessionId: product.liveSessionId, status: 'PENDING', cancelledAt: null,
        ...(session ? { reservation: { status: 'RESERVED', expiresAt: { gt: new Date() } } } : {}) } });
      if (duplicate) throw new ConflictException('A purchase is already pending; resume it from purchase history');
      return tx.paymentOrder.create({ data: {
        userId, purpose: session ? 'LIVE_SESSION' : 'COURSE', courseId: product.courseId, liveSessionId: product.liveSessionId,
        billingProductId: product.id, provider: product.provider, amountMinor: product.amountMinor, currency: product.currency,
        titleSnapshot: item.title, validityDaysSnapshot: product.course?.validityDays, idempotencyKey: key,
        ...(session ? { reservation: { create: { userId, sessionId: session.id, expiresAt: new Date(Math.min(Date.now() + 10 * 60_000, session.startAt.getTime())) } } } : {}),
      }, include: { reservation: true, billingProduct: true } });
    });
  }
  async get(userId: string, id: string) {
    await this.ensureReceipt(id, userId);
    const order = await this.db.paymentOrder.findFirst({
      where: { id, userId },
      include: {
        reservation: true,
        receipt: true,
        billingProduct: true,
        course: { select: { id: true, title: true } },
        liveSession: { select: { id: true, title: true, startAt: true } },
        booking: {
          select: {
            id: true,
            status: true,
            expiresAt: true,
            startAt: true,
            service: { select: { title: true } },
          },
        },
        transactions: { include: { refunds: true } },
      },
    });
    if (!order) throw new NotFoundException();
    return {
      ...order,
      titleSnapshot:
        order.titleSnapshot ??
        order.course?.title ??
        order.liveSession?.title ??
        order.booking?.service?.title ??
        null,
      paymentStatus: computeOrderPaymentStatus(order),
    };
  }
  async ensureReceipt(id: string, userId?: string) {
    return this.db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`receipt:${id}`}, 0))`;
      const order = await tx.paymentOrder.findFirst({
        where: { id, ...(userId ? { userId } : {}) },
        include: {
          receipt: true,
          course: { select: { title: true } },
          liveSession: { select: { title: true } },
          booking: { include: { service: { select: { title: true } } } },
          transactions: { where: { status: 'CAPTURED', verifiedAt: { not: null } }, orderBy: { createdAt: 'asc' } },
        },
      });
      if (!order) throw new NotFoundException();
      if (order.receipt || !order.verifiedAt || order.status !== 'CAPTURED' || !order.fulfilledAt) return;
      const transaction = order.transactions[0];
      if (!transaction || transaction.amountMinor !== order.amountMinor || transaction.currency !== order.currency) return;
      const title =
        order.titleSnapshot ??
        order.course?.title ??
        order.liveSession?.title ??
        order.booking?.service.title ??
        'Purchase';
      await createPurchaseReceiptIfMissing(tx, {
        orderId: id,
        userId: order.userId,
        issuedAt: order.verifiedAt,
        title,
        amountMinor: transaction.amountMinor,
        currency: transaction.currency,
        paymentReference: transaction.providerPaymentId,
        taxInformation: this.config?.get<string>('RECEIPT_TAX_INFORMATION'),
      });
    });
  }
  async history(userId: string) {
    const orders = await this.db.paymentOrder.findMany({
      where: { userId },
      include: {
        reservation: true,
        receipt: true,
        billingProduct: true,
        course: { select: { id: true, title: true } },
        liveSession: { select: { id: true, title: true, startAt: true } },
        booking: {
          select: {
            id: true,
            status: true,
            expiresAt: true,
            startAt: true,
            service: { select: { title: true } },
          },
        },
        transactions: { include: { refunds: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    const now = new Date();
    return orders.map(order => ({
      ...order,
      titleSnapshot:
        order.titleSnapshot ??
        order.course?.title ??
        order.liveSession?.title ??
        order.booking?.service?.title ??
        null,
      paymentStatus: computeOrderPaymentStatus(order, now),
    }));
  }
  async cancel(userId: string, id: string) {
    return this.db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`order:${id}`}, 0))`;
      const order = await tx.paymentOrder.findFirst({ where: { id, userId, billingProductId: { not: null } } });
      if (!order) throw new NotFoundException();
      if (order.status !== 'PENDING') throw new ConflictException('Settled purchases require store refund processing');
      await tx.seatReservation.updateMany({ where: { orderId: id, status: 'RESERVED' }, data: { status: 'CANCELLED' } });
      return tx.paymentOrder.update({ where: { id }, data: { cancelledAt: new Date(), status: 'FAILED' } });
    });
  }
  async restore(userId: string, store: Store, proof: string) {
    const remote = await this.verifier.verify(store, proof);
    const transaction = await this.db.paymentTransaction.findUnique({ where: { provider_providerPaymentId: { provider: store, providerPaymentId: remote.transactionId } } });
    let id = transaction?.orderId;
    if (!id && remote.accountId !== userId) {
      const bound = UUID_RE.test(remote.accountId) ? await this.db.paymentOrder.findFirst({ where: { id: remote.accountId, userId, provider: store, billingProduct: { productId: remote.productId } } }) : null;
      if (!bound) throw new ForbiddenException('Purchase belongs to another account');
      id = bound.id;
    }
    if (!id) {
      const candidates = await this.db.paymentOrder.findMany({ where: { userId, provider: store, billingProduct: { productId: remote.productId }, verifiedAt: null }, orderBy: { createdAt: 'desc' }, take: 2 });
      if (candidates.length !== 1) throw new ConflictException('Purchase needs reconciliation: ambiguous or missing original order');
      id = candidates[0]!.id;
    }
    const result = await this.verify(userId, id, proof);
    const order = await this.get(userId, id);
    return { ...result, purchaseKind: order.billingProduct?.purchaseKind, orderId: id };
  }
  async verify(userId: string, id: string, proof: string) {
    const original = await this.get(userId, id);
    if (!original.billingProduct || !['apple', 'google-play'].includes(original.provider)) throw new BadRequestException();
    const remote = await this.verifier.verify(original.provider as Store, proof);
    if ((remote.purchaseKind && remote.purchaseKind !== original.billingProduct.purchaseKind) || (remote.accountId !== userId && remote.accountId !== id) || remote.productId !== original.billingProduct.productId ||
      !remote.transactionId || remote.transactionId.length > 200 || !Number.isSafeInteger(remote.amountMinor) ||
      remote.amountMinor !== original.amountMinor || remote.currency !== original.currency) throw new ForbiddenException('Store purchase does not match this account and order');
    return this.db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`order:${id}`}, 0))`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`store:${original.provider}:${remote.transactionId}`}, 0))`;
      const order = await tx.paymentOrder.findUniqueOrThrow({ where: { id }, include: { reservation: true } });
      const existing = await tx.paymentTransaction.findUnique({ where: { provider_providerPaymentId: { provider: order.provider, providerPaymentId: remote.transactionId } } });
      if (existing && existing.orderId !== id) throw new ForbiddenException('Transaction already belongs to another purchase');
      if (remote.state === 'PENDING') return { status: order.status };
      if (remote.state === 'CANCELLED') return { status: order.status, providerState: 'CANCELLED' };
      if (remote.state === 'REFUNDED') {
        if (!existing) throw new ConflictException('Refund requires a previously verified transaction');
        await tx.paymentRefund.upsert({ where: { transactionId_idempotencyKey: { transactionId: existing.id, idempotencyKey: 'store-refund' } }, create: { transactionId: existing.id, idempotencyKey: 'store-refund', amountMinor: existing.amountMinor, reason: 'Verified store refund', status: 'PROCESSED' }, update: {} });
        await tx.paymentOrder.update({ where: { id }, data: { status: 'FAILED' } });
        if (order.courseId) await tx.enrollment.updateMany({ where: { userId, courseId: order.courseId, purchaseOrderId: id, accessSource: 'VERIFIED_PURCHASE' }, data: { enrollmentStatus: 'REVOKED' } });
        if (order.liveSessionId) {
          await tx.seatReservation.updateMany({ where: { orderId: id, status: { in: ['RESERVED', 'CONFIRMED'] } }, data: { status: 'CANCELLED' } });
          const newerActive = await tx.paymentOrder.findFirst({ where: { userId, liveSessionId: order.liveSessionId, id: { not: id }, status: 'CAPTURED', verifiedAt: { not: null }, fulfilledAt: { not: null }, transactions: { none: { refunds: { some: { status: 'PROCESSED' } } } } }, select: { id: true } });
          if (!newerActive) await tx.liveSessionRegistration.updateMany({ where: { userId, sessionId: order.liveSessionId }, data: { status: 'CANCELLED', cancelledAt: new Date() } });
        }
        await tx.adminAuditLog.create({ data: { actorUserId: userId, actorRole: 'USER', actionType: 'STORE_REFUND_VERIFIED', targetResource: 'PaymentOrder', targetId: id, result: 'SUCCESS', requestId: id } });
        return { status: 'REFUNDED' };
      }
      if (existing) return { status: order.status }; // Never replay grants or notifications.
      await tx.paymentTransaction.create({ data: { orderId: id, provider: order.provider, providerPaymentId: remote.transactionId, amountMinor: remote.amountMinor, currency: remote.currency, status: 'CAPTURED', verifiedAt: new Date() } });
      let fulfill = !order.cancelledAt;
      if (order.liveSessionId) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('live_session_register_' || ${order.liveSessionId}))`;
        const session = await tx.liveSession.findUniqueOrThrow({ where: { id: order.liveSessionId } });
        const confirmed = await tx.liveSessionRegistration.count({ where: { sessionId: session.id, status: 'REGISTERED' } });
        fulfill = fulfill && session.sessionStatus === 'SCHEDULED' && session.startAt > new Date() && confirmed < session.capacity && order.reservation?.status === 'RESERVED' && order.reservation.expiresAt > new Date();
        if (fulfill) await tx.seatReservation.updateMany({ where: { orderId: id }, data: { status: 'CONFIRMED' } });
        if (fulfill) await tx.liveSessionRegistration.upsert({ where: { userId_sessionId: { userId, sessionId: session.id } }, create: { userId, sessionId: session.id }, update: { status: 'REGISTERED', cancelledAt: null } });
        await tx.seatReservation.updateMany({ where: { orderId: id }, data: { status: fulfill ? 'CONFIRMED' : 'EXPIRED' } });
      }
      if (order.courseId) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`enroll:${userId}:${order.courseId}`}, 0))`;
        const current = await tx.enrollment.findUnique({ where: { userId_courseId: { userId, courseId: order.courseId } } });
        if (current?.enrollmentStatus === 'ACTIVE' && (!current.expiresAt || current.expiresAt > new Date())) fulfill = false;
        if (fulfill) {
          const expiresAt = order.validityDaysSnapshot ? new Date(Date.now() + order.validityDaysSnapshot * 86400000) : null;
          await tx.enrollment.upsert({ where: { userId_courseId: { userId, courseId: order.courseId } }, create: { userId, courseId: order.courseId, accessSource: 'VERIFIED_PURCHASE', purchaseOrderId: id, expiresAt }, update: { enrollmentStatus: 'ACTIVE', accessSource: 'VERIFIED_PURCHASE', purchaseOrderId: id, enrolledAt: new Date(), expiresAt } });
        }
      }
      const status = fulfill ? 'CAPTURED' : 'RECONCILIATION_REQUIRED';
      await tx.paymentOrder.update({ where: { id }, data: { status, verifiedAt: new Date(), fulfilledAt: fulfill ? new Date() : null } });
      await tx.purchaseReceipt.create({ data: { orderId: id, number: `CV-${new Date().getUTCFullYear()}-${randomUUID()}`, issuedAt: remote.purchasedAt ?? new Date(), title: order.titleSnapshot ?? 'Purchase', customerLabel: `Customer ${userId.slice(-8)}`, amountMinor: remote.amountMinor, currency: remote.currency, paymentReference: remote.transactionId, taxInformation: this.config?.get<string>('RECEIPT_TAX_INFORMATION')?.slice(0, 500) || null } });
      await tx.adminAuditLog.create({ data: { actorUserId: userId, actorRole: 'USER', actionType: 'STORE_PURCHASE_VERIFIED', targetResource: 'PaymentOrder', targetId: id, result: 'SUCCESS', requestId: id, updatedValues: { status } } });
      if (fulfill && order.liveSessionId) {
        const session = await tx.liveSession.findUniqueOrThrow({ where: { id: order.liveSessionId } });
        const reminderAt = new Date(session.startAt.getTime() - 3600000);
        if (reminderAt > new Date()) await tx.reminderPreference.create({ data: { userId, entityType: 'LIVE_SESSION', entityId: session.id, scheduledFor: reminderAt, minutesBefore: 60, channel: 'PUSH' } });
      }
      if (fulfill) await this.notify(tx, userId, order.courseId, order.liveSessionId, id);
      return { status };
    });
  }
  private async notify(tx: Prisma.TransactionClient, userId: string, courseId: string | null, sessionId: string | null, orderId: string) {
    await this.notifications.emitHook({ hookType: courseId ? 'COURSE_UPDATE' : 'BOOKING_CONFIRMATION', entityType: courseId ? 'COURSE' : 'LIVE_SESSION', entityId: (courseId ?? sessionId)!, targetAudience: 'BOOKING_OWNER', targetUserId: userId,
      title: courseId ? 'Purchase verified — course access activated' : 'Live class booking confirmed', body: 'Your purchase receipt is available in purchase history.', route: '/purchases', payload: { orderId }, dedupeKey: `commerce:${orderId}` }, tx);
  }
}
