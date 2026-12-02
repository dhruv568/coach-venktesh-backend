import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomUUID } from 'node:crypto';
import { PrismaService } from '../database/prisma.service.js';
import { AvailabilityService } from '../bookings/availability.service.js';
import { NotificationHooksService } from '../notifications/notification-hooks.service.js';
import { receiptPdf } from '../commerce/receipt.js';
import type { PaymentPurpose, Prisma } from '../generated/prisma/client.js';
import {
  configuredProvider,
  RAZORPAY_CLIENT_FACTORY,
  type PaymentProvider,
  type RazorpayClientFactory,
} from './provider.js';
import { inspectRazorpayConfiguration } from './razorpay-config.js';
import {
  inspectDistributionConfiguration,
  type DistributionChannel,
} from './distribution-config.js';
import {
  computeOrderPaymentStatus,
  createPurchaseReceiptIfMissing,
} from './payment-status.js';

const PAYMENT_ENV_KEYS = [
  'NODE_ENV',
  'PAYMENT_PROVIDER',
  'PAYMENTS_ENABLED',
  'RAZORPAY_KEY_ID',
  'RAZORPAY_KEY_SECRET',
  'RAZORPAY_WEBHOOK_SECRET',
  'DISTRIBUTION_CHANNEL',
  'STORE_BILLING_ENABLED',
  'STORE_BILLING_MODE',
  'STORE_BILLING_LIVE_APPROVED',
  'RECEIPT_TAX_INFORMATION',
] as const;

const COURSE_CHECKOUT_TTL_MS = 30 * 60_000;
const LIVE_SEAT_HOLD_TTL_MS = 10 * 60_000;

export interface CreatePaymentOrderInput {
  purpose?: PaymentPurpose;
  bookingId?: string;
  courseId?: string;
  liveSessionId?: string;
  idempotencyKey: string;
  distributionChannel?: DistributionChannel;
}

const PAYMENT_ORDER_INCLUDE = {
  reservation: true,
  receipt: true,
  course: {
    select: {
      id: true,
      title: true,
      validityDays: true,
      validityLabel: true,
    },
  },
  liveSession: {
    select: {
      id: true,
      title: true,
      startAt: true,
    },
  },
  booking: {
    select: {
      id: true,
      startAt: true,
      status: true,
      expiresAt: true,
      service: { select: { title: true } },
    },
  },
  transactions: {
    include: { refunds: true },
    orderBy: { createdAt: 'desc' as const },
  },
} satisfies Prisma.PaymentOrderInclude;

type EnrichedOrder = Prisma.PaymentOrderGetPayload<{
  include: typeof PAYMENT_ORDER_INCLUDE;
}>;

@Injectable()
export class PaymentsService {
  constructor(
    private db: PrismaService,
    private slots: AvailabilityService,
    @Optional() private readonly notifications?: NotificationHooksService,
    @Optional() private readonly config?: ConfigService,
    @Optional() @Inject(RAZORPAY_CLIENT_FACTORY) private readonly clientFactory?: RazorpayClientFactory,
  ) {}

  private resolveEnv(): NodeJS.ProcessEnv {
    if (!this.config) return process.env;
    const resolved: NodeJS.ProcessEnv = { ...process.env };
    for (const key of PAYMENT_ENV_KEYS) {
      const val = this.config.get<string>(key);
      if (typeof val === 'string') {
        resolved[key] = val;
      }
    }
    return resolved;
  }

  provider(): PaymentProvider {
    return configuredProvider(this.resolveEnv(), this.clientFactory);
  }

  getGatewayStatus(): {
    enabled: boolean;
    provider: string;
    currency: 'INR';
    keyId: string | null;
  } {
    const env = this.resolveEnv();
    const inspection = inspectRazorpayConfiguration(env);
    if (!inspection.enabled || !inspection.liveExecutionAllowed) {
      return {
        enabled: false,
        provider: 'disabled',
        currency: 'INR',
        keyId: null,
      };
    }
    const activeProvider = this.provider();
    return {
      enabled: true,
      provider: activeProvider.name,
      currency: 'INR',
      keyId: activeProvider.keyId ?? null,
    };
  }

  getCapabilities() {
    const env = this.resolveEnv();
    const status = this.getGatewayStatus();
    const distribution = inspectDistributionConfiguration(env);
    return {
      ...status,
      distributionChannel: distribution.channel,
      directApkDigitalCheckoutEnabled: distribution.razorpayDigitalCheckoutAllowed,
      storeBillingEnabled: distribution.storeBillingEnabled,
      supportedPurposes: distribution.allowedRazorpayPurposes,
      availableMethods: ['upi', 'card', 'netbanking', 'wallet', 'emi', 'paylater'],
    };
  }

  private formatOrder(order: EnrichedOrder, now = new Date()) {
    const paymentStatus = computeOrderPaymentStatus(order, now);
    const resolvedTitle =
      order.titleSnapshot ??
      order.course?.title ??
      order.liveSession?.title ??
      order.booking?.service?.title ??
      null;
    const effectiveExpiresAt =
      order.expiresAt ?? order.reservation?.expiresAt ?? order.booking?.expiresAt ?? null;
    const lastAttemptFailed =
      order.status === 'PENDING' &&
      order.cancelledAt == null &&
      order.transactions.some((tx) => tx.status === 'FAILED');

    return {
      ...order,
      titleSnapshot: resolvedTitle,
      paymentStatus,
      effectiveExpiresAt,
      lastAttemptFailed,
    };
  }

  async history(userId: string) {
    const orders = await this.db.paymentOrder.findMany({
      where: { userId },
      include: PAYMENT_ORDER_INCLUDE,
      take: 100,
      orderBy: { createdAt: 'desc' },
    });
    const now = new Date();
    return orders.map((order) => this.formatOrder(order, now));
  }

  async get(userId: string, id: string) {
    const order = await this.db.paymentOrder.findFirst({
      where: { id, userId },
      include: PAYMENT_ORDER_INCLUDE,
    });
    if (!order) throw new NotFoundException();
    return this.formatOrder(order);
  }

  async receiptPdfBuffer(userId: string, id: string): Promise<{ number: string; pdf: Buffer }> {
    const taxInformation = this.resolveEnv()['RECEIPT_TAX_INFORMATION'];
    await this.db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`receipt:${id}`}, 0))`;
      const order = await tx.paymentOrder.findFirst({
        where: { id, userId },
        include: {
          receipt: true,
          course: { select: { title: true } },
          liveSession: { select: { title: true } },
          booking: { include: { service: { select: { title: true } } } },
          transactions: {
            where: { status: 'CAPTURED', verifiedAt: { not: null } },
            orderBy: { createdAt: 'asc' },
          },
        },
      });
      if (!order) throw new NotFoundException();
      if (order.receipt || !order.verifiedAt || order.status !== 'CAPTURED' || !order.fulfilledAt) {
        return;
      }
      const transaction = order.transactions[0];
      if (!transaction || transaction.amountMinor !== order.amountMinor || transaction.currency !== order.currency) {
        return;
      }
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
        taxInformation,
      });
    });

    const order = await this.get(userId, id);
    if (!order.receipt) {
      throw new NotFoundException('Verified receipt not available');
    }
    const pdf = await receiptPdf(order.receipt, order.paymentStatus);
    return { number: order.receipt.number, pdf };
  }

  private normalizeCreateInput(
    inputOrBookingId: string | CreatePaymentOrderInput,
    maybeKey?: string,
  ): {
    purpose: PaymentPurpose;
    bookingId?: string;
    courseId?: string;
    liveSessionId?: string;
    idempotencyKey: string;
    distributionChannel?: DistributionChannel;
  } {
    if (typeof inputOrBookingId === 'string') {
      return {
        purpose: 'BOOKING',
        bookingId: inputOrBookingId,
        idempotencyKey: maybeKey ?? '',
      };
    }

    const targets = [
      inputOrBookingId.bookingId ? ('BOOKING' as const) : null,
      inputOrBookingId.courseId ? ('COURSE' as const) : null,
      inputOrBookingId.liveSessionId ? ('LIVE_SESSION' as const) : null,
    ].filter((t): t is PaymentPurpose => t !== null);

    if (targets.length !== 1) {
      throw new BadRequestException('Select exactly one booking, course, or live session target.');
    }
    const inferredPurpose = targets[0]!;
    if (inputOrBookingId.purpose && inputOrBookingId.purpose !== inferredPurpose) {
      throw new BadRequestException('Payment purpose does not match target identifier.');
    }

    return {
      purpose: inferredPurpose,
      bookingId: inputOrBookingId.bookingId,
      courseId: inputOrBookingId.courseId,
      liveSessionId: inputOrBookingId.liveSessionId,
      idempotencyKey: inputOrBookingId.idempotencyKey,
      distributionChannel: inputOrBookingId.distributionChannel,
    };
  }

  private assertDistributionAllowed(
    purpose: PaymentPurpose,
    clientChannel?: DistributionChannel,
  ): void {
    if (purpose === 'BOOKING') return;
    if (clientChannel && clientChannel !== 'direct_apk') {
      throw new ForbiddenException({
        code: 'PAYMENT_CHANNEL_RESTRICTED',
        message: 'Digital product purchases on store-distributed builds must use official store billing.',
      });
    }
    const dist = inspectDistributionConfiguration(this.resolveEnv());
    if (!dist.directApkAllowed) {
      throw new ForbiddenException({
        code: 'PAYMENT_CHANNEL_RESTRICTED',
        message: 'Razorpay checkout for digital products is disabled for the configured distribution channel.',
      });
    }
  }

  async create(
    userId: string,
    inputOrBookingId: string | CreatePaymentOrderInput,
    maybeKey?: string,
  ) {
    const normalized = this.normalizeCreateInput(inputOrBookingId, maybeKey);
    this.assertDistributionAllowed(normalized.purpose, normalized.distributionChannel);
    const provider = this.provider();
    const key = normalized.idempotencyKey;

    const result = await this.db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${userId},0))`;
      const now = new Date();

      const existing = await tx.paymentOrder.findUnique({
        where: { userId_idempotencyKey: { userId, idempotencyKey: key } },
        include: PAYMENT_ORDER_INCLUDE,
      });
      if (existing) {
        if (
          existing.purpose !== normalized.purpose ||
          existing.bookingId !== (normalized.bookingId ?? null) ||
          existing.courseId !== (normalized.courseId ?? null) ||
          existing.liveSessionId !== (normalized.liveSessionId ?? null) ||
          existing.provider !== provider.name
        ) {
          throw new ConflictException({
            code: 'PAYMENT_ORDER_CONFLICT',
            message: 'Payment idempotency key does not match this item.',
          });
        }
        if (existing.status === 'FAILED' || existing.cancelledAt != null) {
          throw new ConflictException({
            code: 'PAYMENT_ORDER_CONFLICT',
            message: 'Previous payment attempt failed or was cancelled. Please start a new payment attempt.',
          });
        }
        if (existing.purpose === 'LIVE_SESSION') {
          if (
            !existing.reservation ||
            existing.reservation.status !== 'RESERVED' ||
            existing.reservation.expiresAt <= now
          ) {
            if (existing.reservation?.status === 'RESERVED') {
              await tx.seatReservation.updateMany({
                where: { orderId: existing.id, status: 'RESERVED' },
                data: { status: 'EXPIRED' },
              });
            }
            if (!existing.providerOrderId) {
              await tx.paymentOrder.update({ where: { id: existing.id }, data: { status: 'FAILED' } });
            }
            throw new BadRequestException({
              code: 'PAYMENT_RESERVATION_EXPIRED',
              message: 'This live class seat reservation has expired. Please reserve another seat.',
            });
          }
        }
        if (!existing.providerOrderId) {
          if (existing.purpose === 'BOOKING' && existing.bookingId) {
            const booking = await tx.booking.findFirst({ where: { id: existing.bookingId, userId } });
            if (
              !booking ||
              booking.status !== 'PENDING_PAYMENT' ||
              booking.paymentStatus !== 'PENDING' ||
              !booking.expiresAt ||
              booking.expiresAt <= now ||
              booking.priceMinorSnapshot <= 0 ||
              booking.currency !== 'INR'
            ) {
              await tx.paymentOrder.update({ where: { id: existing.id }, data: { status: 'FAILED' } });
              throw new BadRequestException({
                code: 'PAYMENT_BOOKING_EXPIRED',
                message: 'This consultation reservation has expired or is no longer payable.',
              });
            }
          } else if (existing.expiresAt && existing.expiresAt <= now) {
            await tx.paymentOrder.update({ where: { id: existing.id }, data: { status: 'FAILED' } });
            throw new BadRequestException({
              code: 'PAYMENT_ORDER_EXPIRED',
              message: 'This checkout order has expired. Please start a new checkout.',
            });
          }
          return { order: existing, fresh: true };
        }
        return { order: existing, fresh: false };
      }

      const recent = await tx.paymentOrder.count({
        where: { userId, createdAt: { gte: new Date(Date.now() - 60000) } },
      });
      if (recent >= 10) throw new HttpException('Too many order requests', 429);

      if (normalized.purpose === 'BOOKING') {
        return this.prepareBookingOrder(tx, userId, normalized.bookingId!, provider.name, key, now);
      }
      if (normalized.purpose === 'COURSE') {
        return this.prepareCourseOrder(tx, userId, normalized.courseId!, provider.name, key, now);
      }
      return this.prepareLiveSessionOrder(tx, userId, normalized.liveSessionId!, provider.name, key, now);
    });

    if (!result.fresh) return this.formatOrder(result.order);

    const order = result.order;
    try {
      const providerOrderId = await provider.order(order.id, order.amountMinor, order.currency);
      if (!providerOrderId || typeof providerOrderId !== 'string') {
        throw new ServiceUnavailableException({
          code: 'PAYMENT_GATEWAY_UNAVAILABLE',
          message: 'Payment gateway returned an empty order reference.',
        });
      }
      const updated = await this.db.paymentOrder.update({
        where: { id: order.id },
        data: { providerOrderId },
        include: PAYMENT_ORDER_INCLUDE,
      });
      return this.formatOrder(updated);
    } catch (err) {
      const isTimeout = err instanceof HttpException && err.message.includes('timed out');
      if (!isTimeout) {
        await this.db
          .$transaction(async (tx) => {
            await tx.paymentOrder.updateMany({
              where: { id: order.id, providerOrderId: null, status: 'PENDING' },
              data: { status: 'FAILED' },
            });
            await tx.seatReservation.updateMany({
              where: { orderId: order.id, status: 'RESERVED' },
              data: { status: 'CANCELLED' },
            });
          })
          .catch(() => {});
      }
      if (err instanceof ServiceUnavailableException) {
        const resp = err.getResponse();
        if (typeof resp === 'object' && resp !== null && 'code' in resp) throw err;
      }
      throw new ServiceUnavailableException({
        code: 'PAYMENT_GATEWAY_UNAVAILABLE',
        message: 'Unable to initiate Razorpay checkout order. Please retry.',
      });
    }
  }

  private async prepareBookingOrder(
    tx: Prisma.TransactionClient,
    userId: string,
    bookingId: string,
    providerName: string,
    key: string,
    now: Date,
  ) {
    const booking = await tx.booking.findFirst({
      where: { id: bookingId, userId },
      include: { service: { select: { title: true } } },
    });
    if (!booking) throw new NotFoundException();
    if (booking.status !== 'PENDING_PAYMENT' || booking.paymentStatus !== 'PENDING') {
      throw new BadRequestException({
        code: 'PAYMENT_BOOKING_NOT_ELIGIBLE',
        message: 'Consultation booking is not awaiting payment.',
      });
    }
    if (!booking.expiresAt || booking.expiresAt <= now) {
      throw new BadRequestException({
        code: 'PAYMENT_BOOKING_EXPIRED',
        message: 'Consultation reservation window expired. Please select a new slot.',
      });
    }
    if (booking.priceMinorSnapshot <= 0 || booking.currency !== 'INR') {
      throw new BadRequestException({
        code: 'PAYMENT_BOOKING_NOT_ELIGIBLE',
        message: 'Consultation amount or currency is invalid for online checkout.',
      });
    }
    const activeOrder = await tx.paymentOrder.findFirst({
      where: { bookingId, status: { not: 'FAILED' } },
      orderBy: { createdAt: 'desc' },
      include: PAYMENT_ORDER_INCLUDE,
    });
    if (activeOrder) {
      if (
        activeOrder.status === 'PENDING' &&
        !activeOrder.providerOrderId &&
        activeOrder.userId === userId &&
        activeOrder.provider === providerName
      ) {
        return { order: activeOrder, fresh: true };
      }
      throw new ConflictException({
        code: 'PAYMENT_ORDER_CONFLICT',
        message: 'A pending payment order already exists for this consultation. Reloading order details.',
      });
    }
    const order = await tx.paymentOrder.create({
      data: {
        userId,
        bookingId,
        idempotencyKey: key,
        id: randomUUID(),
        purpose: 'BOOKING',
        amountMinor: booking.priceMinorSnapshot,
        currency: booking.currency,
        provider: providerName,
        titleSnapshot: booking.service?.title ?? 'Consultation',
        expiresAt: booking.expiresAt,
      },
      include: PAYMENT_ORDER_INCLUDE,
    });
    return { order, fresh: true };
  }

  private async prepareCourseOrder(
    tx: Prisma.TransactionClient,
    userId: string,
    courseId: string,
    providerName: string,
    key: string,
    now: Date,
  ) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`enroll:${userId}:${courseId}`}, 0))`;
    const course = await tx.course.findFirst({
      where: { id: courseId, publicationStatus: 'PUBLISHED', category: { isActive: true } },
    });
    if (!course) {
      throw new NotFoundException({
        code: 'PAYMENT_COURSE_NOT_ELIGIBLE',
        message: 'Course was not found or is not published for enrollment.',
      });
    }
    if (course.priceMinor <= 0) {
      throw new BadRequestException({
        code: 'PAYMENT_COURSE_NOT_ELIGIBLE',
        message: 'Free courses do not require payment checkout.',
      });
    }
    if (course.currency !== 'INR') {
      throw new BadRequestException({
        code: 'PAYMENT_COURSE_NOT_ELIGIBLE',
        message: 'Course currency is not supported for Razorpay checkout.',
      });
    }

    const enrollment = await tx.enrollment.findUnique({
      where: { userId_courseId: { userId, courseId } },
    });
    if (enrollment?.enrollmentStatus === 'ACTIVE' && (!enrollment.expiresAt || enrollment.expiresAt > now)) {
      throw new ConflictException({
        code: 'PAYMENT_COURSE_ALREADY_OWNED',
        message: 'You already have active access to this course.',
      });
    }

    const pendingOrders = await tx.paymentOrder.findMany({
      where: {
        userId,
        courseId,
        purpose: 'COURSE',
        status: 'PENDING',
        cancelledAt: null,
      },
      orderBy: { createdAt: 'desc' },
      include: PAYMENT_ORDER_INCLUDE,
    });

    for (const pending of pendingOrders) {
      const isExpired = pending.expiresAt ? pending.expiresAt <= now : pending.createdAt.getTime() + COURSE_CHECKOUT_TTL_MS <= now.getTime();
      const priceChanged = pending.amountMinor !== course.priceMinor || pending.currency !== course.currency;
      if (isExpired || priceChanged) {
        if (!pending.providerOrderId) {
          await tx.paymentOrder.update({ where: { id: pending.id }, data: { status: 'FAILED' } });
        } else if (priceChanged) {
          await tx.paymentOrder.update({
            where: { id: pending.id },
            data: { cancelledAt: now, status: 'FAILED' },
          });
        }
        continue;
      }
      if (!pending.providerOrderId && pending.provider === providerName) {
        return { order: pending, fresh: true };
      }
      throw new ConflictException({
        code: 'PAYMENT_ORDER_CONFLICT',
        message: 'A pending payment order already exists for this course. Resume or cancel it before starting a new order.',
      });
    }

    const order = await tx.paymentOrder.create({
      data: {
        id: randomUUID(),
        userId,
        purpose: 'COURSE',
        courseId: course.id,
        provider: providerName,
        amountMinor: course.priceMinor,
        currency: course.currency,
        titleSnapshot: course.title,
        validityDaysSnapshot: course.validityDays,
        expiresAt: new Date(now.getTime() + COURSE_CHECKOUT_TTL_MS),
        idempotencyKey: key,
      },
      include: PAYMENT_ORDER_INCLUDE,
    });
    return { order, fresh: true };
  }

  private async prepareLiveSessionOrder(
    tx: Prisma.TransactionClient,
    userId: string,
    liveSessionId: string,
    providerName: string,
    key: string,
    now: Date,
  ) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('live_session_register_' || ${liveSessionId}))`;
    const session = await tx.liveSession.findFirst({
      where: { id: liveSessionId, publicationStatus: 'PUBLISHED' },
    });
    if (!session) {
      throw new NotFoundException({
        code: 'PAYMENT_LIVE_CLASS_NOT_ELIGIBLE',
        message: 'Live class was not found.',
      });
    }
    if (session.accessType !== 'PAID') {
      throw new BadRequestException({
        code: 'PAYMENT_LIVE_CLASS_NOT_ELIGIBLE',
        message: 'This live class does not use paid seat checkout.',
      });
    }
    if (session.sessionStatus !== 'SCHEDULED' || session.startAt <= now) {
      throw new ConflictException({
        code: 'PAYMENT_LIVE_CLASS_NOT_ELIGIBLE',
        message: 'This live class is no longer open for paid seat booking.',
      });
    }
    if (session.priceMinor <= 0 || session.currency !== 'INR') {
      throw new BadRequestException({
        code: 'PAYMENT_LIVE_CLASS_NOT_ELIGIBLE',
        message: 'Live class price or currency is invalid for Razorpay checkout.',
      });
    }

    const existingReg = await tx.liveSessionRegistration.findUnique({
      where: { userId_sessionId: { userId, sessionId: session.id } },
    });
    if (existingReg?.status === 'REGISTERED') {
      throw new ConflictException({
        code: 'PAYMENT_LIVE_CLASS_ALREADY_BOOKED',
        message: 'You are already registered for this live class.',
      });
    }

    const alreadyPaid = await tx.paymentOrder.findFirst({
      where: {
        userId,
        liveSessionId: session.id,
        purpose: 'LIVE_SESSION',
        status: 'CAPTURED',
        verifiedAt: { not: null },
        fulfilledAt: { not: null },
        transactions: { none: { refunds: { some: { status: 'PROCESSED' } } } },
      },
      select: { id: true },
    });
    if (alreadyPaid) {
      throw new ConflictException({
        code: 'PAYMENT_LIVE_CLASS_ALREADY_BOOKED',
        message: 'A verified paid seat already exists for your account on this live class.',
      });
    }

    // Expire any stale reservations owned by this user so they don't look active.
    await tx.seatReservation.updateMany({
      where: { userId, sessionId: session.id, status: 'RESERVED', expiresAt: { lte: now } },
      data: { status: 'EXPIRED' },
    });

    const activeDuplicate = await tx.paymentOrder.findFirst({
      where: {
        userId,
        liveSessionId: session.id,
        purpose: 'LIVE_SESSION',
        status: 'PENDING',
        cancelledAt: null,
        reservation: { status: 'RESERVED', expiresAt: { gt: now } },
      },
      orderBy: { createdAt: 'desc' },
      include: PAYMENT_ORDER_INCLUDE,
    });
    if (activeDuplicate) {
      if (
        !activeDuplicate.providerOrderId &&
        activeDuplicate.provider === providerName &&
        activeDuplicate.amountMinor === session.priceMinor
      ) {
        return { order: activeDuplicate, fresh: true };
      }
      throw new ConflictException({
        code: 'PAYMENT_ORDER_CONFLICT',
        message: 'You already have an active seat reservation pending payment for this live class.',
      });
    }

    const [confirmed, reserved] = await Promise.all([
      tx.liveSessionRegistration.count({ where: { sessionId: session.id, status: 'REGISTERED' } }),
      tx.seatReservation.count({ where: { sessionId: session.id, status: 'RESERVED', expiresAt: { gt: now } } }),
    ]);
    if (confirmed + reserved >= session.capacity) {
      throw new ConflictException({
        code: 'PAYMENT_LIVE_CLASS_FULL',
        message: 'This live class is currently fully booked.',
      });
    }

    const holdUntil = new Date(Math.min(now.getTime() + LIVE_SEAT_HOLD_TTL_MS, session.startAt.getTime()));
    const order = await tx.paymentOrder.create({
      data: {
        id: randomUUID(),
        userId,
        purpose: 'LIVE_SESSION',
        liveSessionId: session.id,
        provider: providerName,
        amountMinor: session.priceMinor,
        currency: session.currency,
        titleSnapshot: session.title,
        expiresAt: holdUntil,
        idempotencyKey: key,
        reservation: {
          create: {
            userId,
            sessionId: session.id,
            expiresAt: holdUntil,
          },
        },
      },
      include: PAYMENT_ORDER_INCLUDE,
    });
    return { order, fresh: true };
  }

  async cancel(userId: string, id: string) {
    return this.db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`order:${id}`}, 0))`;
      const order = await tx.paymentOrder.findFirst({
        where: { id, userId },
        include: PAYMENT_ORDER_INCLUDE,
      });
      if (!order) throw new NotFoundException();
      if (order.status === 'CAPTURED') {
        throw new ConflictException({
          code: 'PAYMENT_ORDER_CONFLICT',
          message: 'Completed payments cannot be cancelled; request a refund via support.',
        });
      }
      if (order.status === 'RECONCILIATION_REQUIRED') {
        throw new ConflictException({
          code: 'PAYMENT_ORDER_CONFLICT',
          message: 'This order is awaiting payment reconciliation.',
        });
      }
      if (order.cancelledAt != null || order.status === 'FAILED') {
        return this.formatOrder(order);
      }

      if (order.liveSessionId) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('live_session_register_' || ${order.liveSessionId}))`;
        await tx.seatReservation.updateMany({
          where: { orderId: id, status: 'RESERVED' },
          data: { status: 'CANCELLED' },
        });
      }

      const updated = await tx.paymentOrder.update({
        where: { id },
        data: { cancelledAt: new Date(), status: 'FAILED' },
        include: PAYMENT_ORDER_INCLUDE,
      });
      return this.formatOrder(updated);
    });
  }

  async verify(userId: string, id: string, payment: string, signature: string) {
    const p = this.provider();
    const order = await this.db.paymentOrder.findFirst({ where: { id, userId } });
    if (!order) throw new NotFoundException();
    if (
      !['BOOKING', 'COURSE', 'LIVE_SESSION'].includes(order.purpose) ||
      !order.providerOrderId ||
      order.provider !== p.name
    ) {
      throw new BadRequestException({
        code: 'PAYMENT_BOOKING_NOT_ELIGIBLE',
        message: 'Payment order cannot be verified.',
      });
    }
    p.verifyCheckout(order.providerOrderId, payment, signature);
    return this.settle(p, id, payment);
  }

  async webhook(body: Buffer, signature: string, eventId?: string) {
    const p = this.provider();
    p.verifyWebhook(body, signature);
    const hash = createHash('sha256').update(body).digest('hex');
    let payload: {
      event?: unknown;
      payload?: {
        payment?: { entity?: { order_id?: unknown; id?: unknown } };
        refund?: { entity?: { id?: unknown; payment_id?: unknown; amount?: unknown; currency?: unknown; status?: unknown } };
      };
    };
    try {
      payload = JSON.parse(body.toString()) as typeof payload;
    } catch {
      throw new BadRequestException();
    }
    if (typeof payload?.event !== 'string') {
      return { ignored: true };
    }

    const normalizedEventId = typeof eventId === 'string' && eventId.trim() ? eventId.trim() : hash;
    if (normalizedEventId.length > 150) {
      throw new BadRequestException();
    }

    if (['payment.captured', 'payment.failed'].includes(payload.event)) {
      const entity = payload?.payload?.payment?.entity;
      if (
        !entity ||
        typeof entity.order_id !== 'string' ||
        !entity.order_id ||
        typeof entity.id !== 'string' ||
        !/^pay_[a-zA-Z0-9]+$/.test(entity.id)
      ) {
        throw new BadRequestException();
      }
      const order = await this.db.paymentOrder.findUnique({
        where: { provider_providerOrderId: { provider: p.name, providerOrderId: entity.order_id } },
      });
      if (!order) throw new NotFoundException();
      return this.settle(p, order.id, entity.id, {
        eventId: normalizedEventId,
        hash,
        type: payload.event,
      });
    }

    if (['refund.created', 'refund.processed', 'refund.failed'].includes(payload.event)) {
      const refundEntity = payload?.payload?.refund?.entity;
      if (
        !refundEntity ||
        typeof refundEntity.id !== 'string' ||
        !/^rfnd_[A-Za-z0-9]+$/.test(refundEntity.id) ||
        typeof refundEntity.payment_id !== 'string' ||
        !/^pay_[A-Za-z0-9]+$/.test(refundEntity.payment_id)
      ) {
        throw new BadRequestException();
      }
      return this.settleRefund(
        p,
        {
          id: refundEntity.id,
          paymentId: refundEntity.payment_id,
          amount: typeof refundEntity.amount === 'number' ? refundEntity.amount : Number(refundEntity.amount),
          currency: typeof refundEntity.currency === 'string' ? refundEntity.currency : 'INR',
        },
        { eventId: normalizedEventId, hash, type: payload.event },
      );
    }

    return { ignored: true };
  }

  private async settle(
    p: PaymentProvider,
    id: string,
    payment: string,
    event?: { eventId: string; hash: string; type: string },
  ) {
    let remote: Awaited<ReturnType<PaymentProvider['fetch']>>;
    try {
      remote = await p.fetch(payment);
    } catch (err) {
      if (err instanceof HttpException) throw err;
      throw new ServiceUnavailableException('Payment verification failed');
    }

    const taxInformation = this.resolveEnv()['RECEIPT_TAX_INFORMATION'];

    return this.db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`order:${id}`}, 0))`;
      const o = await tx.paymentOrder.findUniqueOrThrow({
        where: { id },
        include: { reservation: true, receipt: true },
      });
      if (
        remote.order !== o.providerOrderId ||
        remote.payment !== payment ||
        !Number.isInteger(remote.amount) ||
        remote.amount <= 0 ||
        remote.amount !== o.amountMinor ||
        remote.currency !== o.currency ||
        o.currency !== 'INR' ||
        p.name !== o.provider
      ) {
        throw new ForbiddenException({
          code: 'PAYMENT_AMOUNT_MISMATCH',
          message: 'Payment details do not match order amount or currency.',
        });
      }
      if (!['captured', 'failed', 'refunded'].includes(remote.status)) {
        throw new ConflictException({
          code: 'PAYMENT_NOT_CAPTURED',
          message: 'Payment is authorized or pending and has not been captured yet.',
        });
      }
      if (event) {
        const entry = await tx.paymentWebhookEvent.createMany({
          data: {
            provider: p.name,
            eventId: event.eventId,
            payloadHash: event.hash,
            eventType: event.type,
            processedAt: new Date(),
          },
          skipDuplicates: true,
        });
        if (!entry.count) return { status: o.status, duplicate: true };
      }

      const captured = remote.status === 'captured';
      const prior = await tx.paymentTransaction.findUnique({
        where: { provider_providerPaymentId: { provider: p.name, providerPaymentId: payment } },
      });
      if (prior && prior.orderId !== id) {
        throw new ForbiddenException();
      }
      if (prior?.status === 'CAPTURED' && o.status === 'CAPTURED') {
        return { status: o.status };
      }

      // Preserve already-captured orders if a distinct payment attempt or out-of-order failure arrives.
      if (o.status === 'CAPTURED') {
        await tx.paymentTransaction.upsert({
          where: { provider_providerPaymentId: { provider: p.name, providerPaymentId: payment } },
          create: {
            orderId: id,
            provider: p.name,
            providerPaymentId: payment,
            amountMinor: o.amountMinor,
            currency: o.currency,
            status: captured ? 'CAPTURED' : 'FAILED',
            verifiedAt: new Date(),
          },
          update: {
            status: captured ? 'CAPTURED' : 'FAILED',
            verifiedAt: new Date(),
          },
        });
        if (captured && typeof tx.systemOperationEvent?.create === 'function') {
          await tx.systemOperationEvent.create({
            data: {
              category: 'INTEGRATION',
              operationName: 'RAZORPAY_DUPLICATE_CAPTURE',
              status: 'FAILED',
              sanitizedMessage: 'Duplicate captured payment received for an already-captured order',
              metadata: { orderId: id, provider: p.name },
            },
          });
        }
        return { status: o.status };
      }

      await tx.paymentTransaction.upsert({
        where: { provider_providerPaymentId: { provider: p.name, providerPaymentId: payment } },
        create: {
          orderId: id,
          provider: p.name,
          providerPaymentId: payment,
          amountMinor: o.amountMinor,
          currency: o.currency,
          status: captured ? 'CAPTURED' : 'FAILED',
          verifiedAt: new Date(),
        },
        update: { status: captured ? 'CAPTURED' : 'FAILED', verifiedAt: new Date() },
      });
      if (remote.status === 'failed') {
        return { status: o.status }; // Another payment attempt can still capture the same order.
      }
      if (remote.status === 'refunded') {
        await tx.paymentOrder.update({
          where: { id },
          data: { status: 'RECONCILIATION_REQUIRED', verifiedAt: new Date() },
        });
        return { status: 'RECONCILIATION_REQUIRED' };
      }

      const now = new Date();
      let confirmed = false;

      if (o.purpose === 'BOOKING') {
        confirmed = await this.fulfillBookingOrder(tx, o, remote.amount, remote.currency, now);
      } else if (o.purpose === 'COURSE') {
        confirmed = await this.fulfillCourseOrder(tx, o, payment, now, taxInformation);
      } else if (o.purpose === 'LIVE_SESSION') {
        confirmed = await this.fulfillLiveSessionOrder(tx, o, payment, now, taxInformation);
      }

      const status = confirmed ? 'CAPTURED' : 'RECONCILIATION_REQUIRED';
      await tx.paymentOrder.update({
        where: { id },
        data: { status, verifiedAt: now, ...(confirmed ? { fulfilledAt: now } : {}) },
      });
      return { status };
    });
  }

  private async fulfillBookingOrder(
    tx: Prisma.TransactionClient,
    o: {
      id: string;
      userId: string;
      bookingId: string | null;
      cancelledAt: Date | null;
    },
    remoteAmount: number,
    remoteCurrency: string,
    now: Date,
  ): Promise<boolean> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('booking_schedule_lock'))`;
    const b = o.bookingId
      ? await tx.booking.findUnique({
          where: { id: o.bookingId },
          include: { service: { select: { title: true } } },
        })
      : null;

    let eligible = false;
    if (
      !o.cancelledAt &&
      b &&
      b.userId === o.userId &&
      b.status === 'PENDING_PAYMENT' &&
      b.paymentStatus === 'PENDING' &&
      b.expiresAt &&
      b.expiresAt > now &&
      b.priceMinorSnapshot === remoteAmount &&
      b.currency === remoteCurrency
    ) {
      try {
        eligible = await this.slots.validateSlotAvailability(
          b.consultationServiceId,
          b.startAt,
          b.endAt,
          b.id,
          tx,
        );
      } catch (e) {
        if (!(e instanceof BadRequestException || e instanceof NotFoundException)) throw e;
      }
    }

    const confirmed = Boolean(
      eligible &&
        b &&
        (
          await tx.booking.updateMany({
            where: { id: b.id, status: 'PENDING_PAYMENT', paymentStatus: 'PENDING', expiresAt: { gt: now } },
            data: { status: 'CONFIRMED', paymentStatus: 'PAID', expiresAt: null },
          })
        ).count === 1,
    );

    if (confirmed && b) {
      await this.notifications?.prepareBookingConfirmed(
        {
          id: b.id,
          userId: b.userId,
          serviceTitle: b.service?.title ?? 'Consultation',
          startAt: b.startAt,
        },
        tx,
      );
    }
    return confirmed;
  }

  private async fulfillCourseOrder(
    tx: Prisma.TransactionClient,
    o: {
      id: string;
      userId: string;
      courseId: string | null;
      amountMinor: number;
      currency: string;
      cancelledAt: Date | null;
      expiresAt: Date | null;
      titleSnapshot: string | null;
      validityDaysSnapshot: number | null;
    },
    paymentId: string,
    now: Date,
    taxInformation?: string,
  ): Promise<boolean> {
    if (!o.courseId || o.cancelledAt != null || (o.expiresAt && o.expiresAt <= now)) {
      return false;
    }

    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`enroll:${o.userId}:${o.courseId}`}, 0))`;
    const course = await tx.course.findFirst({
      where: { id: o.courseId, publicationStatus: 'PUBLISHED' },
      select: { id: true, title: true, validityDays: true },
    });
    if (!course) return false;

    const existing = await tx.enrollment.findUnique({
      where: { userId_courseId: { userId: o.userId, courseId: o.courseId } },
    });
    if (existing?.enrollmentStatus === 'ACTIVE' && (!existing.expiresAt || existing.expiresAt > now)) {
      return false;
    }

    const validityDays = o.validityDaysSnapshot ?? course.validityDays;
    const expiresAt = validityDays ? new Date(now.getTime() + validityDays * 86_400_000) : null;

    await tx.enrollment.upsert({
      where: { userId_courseId: { userId: o.userId, courseId: o.courseId } },
      create: {
        userId: o.userId,
        courseId: o.courseId,
        enrollmentStatus: 'ACTIVE',
        accessSource: 'VERIFIED_PURCHASE',
        purchaseOrderId: o.id,
        enrolledAt: now,
        expiresAt,
      },
      update: {
        enrollmentStatus: 'ACTIVE',
        accessSource: 'VERIFIED_PURCHASE',
        purchaseOrderId: o.id,
        enrolledAt: now,
        expiresAt,
      },
    });

    await createPurchaseReceiptIfMissing(tx, {
      orderId: o.id,
      userId: o.userId,
      issuedAt: now,
      title: o.titleSnapshot ?? course.title,
      amountMinor: o.amountMinor,
      currency: o.currency,
      paymentReference: paymentId,
      taxInformation,
    });

    await tx.adminAuditLog.create({
      data: {
        actorUserId: o.userId,
        actorRole: 'USER',
        actionType: 'RAZORPAY_PURCHASE_VERIFIED',
        targetResource: 'PaymentOrder',
        targetId: o.id,
        result: 'SUCCESS',
        requestId: o.id,
        updatedValues: { purpose: 'COURSE', courseId: o.courseId, status: 'CAPTURED' },
      },
    });

    await this.notifications?.emitHook(
      {
        hookType: 'COURSE_UPDATE',
        entityType: 'COURSE',
        entityId: o.courseId,
        targetAudience: 'BOOKING_OWNER',
        targetUserId: o.userId,
        title: 'Purchase verified — course access activated',
        body: 'Your payment has been verified and course lessons are unlocked.',
        route: '/purchases',
        payload: { orderId: o.id, courseId: o.courseId },
        dedupeKey: `commerce:${o.id}`,
      },
      tx,
    );

    return true;
  }

  private async fulfillLiveSessionOrder(
    tx: Prisma.TransactionClient,
    o: {
      id: string;
      userId: string;
      liveSessionId: string | null;
      amountMinor: number;
      currency: string;
      cancelledAt: Date | null;
      titleSnapshot: string | null;
      reservation: { status: string; expiresAt: Date } | null;
    },
    paymentId: string,
    now: Date,
    taxInformation?: string,
  ): Promise<boolean> {
    if (!o.liveSessionId) return false;

    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('live_session_register_' || ${o.liveSessionId}))`;
    const session = await tx.liveSession.findUnique({ where: { id: o.liveSessionId } });
    if (!session) return false;

    const existingReg = await tx.liveSessionRegistration.findUnique({
      where: { userId_sessionId: { userId: o.userId, sessionId: session.id } },
    });
    const confirmedCount = await tx.liveSessionRegistration.count({
      where: { sessionId: session.id, status: 'REGISTERED' },
    });

    const eligible =
      o.cancelledAt == null &&
      session.publicationStatus === 'PUBLISHED' &&
      session.accessType === 'PAID' &&
      session.sessionStatus === 'SCHEDULED' &&
      session.startAt > now &&
      existingReg?.status !== 'REGISTERED' &&
      confirmedCount < session.capacity &&
      o.reservation?.status === 'RESERVED' &&
      o.reservation.expiresAt > now;

    if (!eligible) {
      await tx.seatReservation.updateMany({
        where: { orderId: o.id, status: 'RESERVED' },
        data: { status: o.cancelledAt ? 'CANCELLED' : 'EXPIRED' },
      });
      return false;
    }

    // Confirm reservation before inserting registration so capacity trigger sees the converted seat.
    await tx.seatReservation.updateMany({
      where: { orderId: o.id, status: 'RESERVED' },
      data: { status: 'CONFIRMED' },
    });

    await tx.liveSessionRegistration.upsert({
      where: { userId_sessionId: { userId: o.userId, sessionId: session.id } },
      create: {
        userId: o.userId,
        sessionId: session.id,
        status: 'REGISTERED',
        reminderEnabled: true,
        registeredAt: now,
      },
      update: {
        status: 'REGISTERED',
        cancelledAt: null,
        registeredAt: now,
      },
    });

    const reminderAt = new Date(session.startAt.getTime() - 60 * 60 * 1000);
    if (reminderAt > now) {
      const existingReminder = await tx.reminderPreference.findFirst({
        where: { userId: o.userId, entityType: 'LIVE_SESSION', entityId: session.id },
      });
      if (!existingReminder) {
        await tx.reminderPreference.create({
          data: {
            userId: o.userId,
            entityType: 'LIVE_SESSION',
            entityId: session.id,
            scheduledFor: reminderAt,
            minutesBefore: 60,
            channel: 'PUSH',
          },
        });
      }
    }

    await createPurchaseReceiptIfMissing(tx, {
      orderId: o.id,
      userId: o.userId,
      issuedAt: now,
      title: o.titleSnapshot ?? session.title,
      amountMinor: o.amountMinor,
      currency: o.currency,
      paymentReference: paymentId,
      taxInformation,
    });

    await tx.adminAuditLog.create({
      data: {
        actorUserId: o.userId,
        actorRole: 'USER',
        actionType: 'RAZORPAY_PURCHASE_VERIFIED',
        targetResource: 'PaymentOrder',
        targetId: o.id,
        result: 'SUCCESS',
        requestId: o.id,
        updatedValues: { purpose: 'LIVE_SESSION', liveSessionId: session.id, status: 'CAPTURED' },
      },
    });

    await this.notifications?.emitHook(
      {
        hookType: 'BOOKING_CONFIRMATION',
        entityType: 'LIVE_SESSION',
        entityId: session.id,
        targetAudience: 'BOOKING_OWNER',
        targetUserId: o.userId,
        title: 'Live class booking confirmed',
        body: 'Your payment and live class seat reservation are confirmed.',
        route: '/purchases',
        payload: { orderId: o.id, liveSessionId: session.id },
        dedupeKey: `commerce:${o.id}`,
      },
      tx,
    );

    return true;
  }

  private async settleRefund(
    p: PaymentProvider,
    refund: { id: string; paymentId: string; amount: number; currency: string },
    event: { eventId: string; hash: string; type: string },
  ) {
    let remotePayment: Awaited<ReturnType<PaymentProvider['fetch']>>;
    let remoteRefund: Awaited<ReturnType<NonNullable<PaymentProvider['fetchRefund']>>> = null;
    try {
      remotePayment = await p.fetch(refund.paymentId);
      if (p.fetchRefund) {
        remoteRefund = await p.fetchRefund(refund.id, refund.paymentId);
      }
    } catch (err) {
      if (err instanceof HttpException) throw err;
      throw new ServiceUnavailableException('Payment refund verification failed');
    }

    const verifiedAmount = remoteRefund ? remoteRefund.amount : refund.amount;
    const verifiedCurrency = remoteRefund ? remoteRefund.currency : refund.currency;
    const verifiedStatusRaw = remoteRefund
      ? remoteRefund.status
      : event.type === 'refund.failed'
        ? 'failed'
        : event.type === 'refund.processed'
          ? 'processed'
          : 'pending';

    if (
      remotePayment.payment !== refund.paymentId ||
      remotePayment.currency !== 'INR' ||
      verifiedCurrency !== 'INR' ||
      !Number.isInteger(verifiedAmount) ||
      verifiedAmount <= 0 ||
      (remoteRefund && (remoteRefund.id !== refund.id || remoteRefund.paymentId !== refund.paymentId))
    ) {
      throw new ForbiddenException({
        code: 'PAYMENT_REFUND_CONFLICT',
        message: 'Refund details do not match payment provider records.',
      });
    }

    if (event.type === 'refund.processed' && !remoteRefund) {
      const gatewayReflectsRefund =
        remotePayment.status === 'refunded' ||
        (remotePayment.amountRefunded ?? 0) >= verifiedAmount ||
        ['partial', 'full'].includes(remotePayment.refundStatus ?? '');
      if (!gatewayReflectsRefund) {
        throw new ConflictException({
          code: 'PAYMENT_REFUND_CONFLICT',
          message: 'Refund is not yet reflected as processed on the payment gateway.',
        });
      }
    }

    const mappedRefundStatus =
      verifiedStatusRaw === 'processed'
        ? 'PROCESSED'
        : verifiedStatusRaw === 'failed'
          ? 'FAILED'
          : 'REQUESTED';

    return this.db.$transaction(async (tx) => {
      const txRecord = await tx.paymentTransaction.findUnique({
        where: { provider_providerPaymentId: { provider: p.name, providerPaymentId: refund.paymentId } },
        include: {
          order: {
            include: PAYMENT_ORDER_INCLUDE,
          },
        },
      });
      if (!txRecord) {
        throw new NotFoundException();
      }

      const order = txRecord.order;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`order:${order.id}`}, 0))`;

      const entry = await tx.paymentWebhookEvent.createMany({
        data: {
          provider: p.name,
          eventId: event.eventId,
          payloadHash: event.hash,
          eventType: event.type,
          processedAt: new Date(),
        },
        skipDuplicates: true,
      });
      if (!entry.count) {
        return { status: computeOrderPaymentStatus(order), duplicate: true };
      }

      if (verifiedAmount > txRecord.amountMinor) {
        throw new ForbiddenException({
          code: 'PAYMENT_REFUND_CONFLICT',
          message: 'Refund amount exceeds captured payment transaction.',
        });
      }

      await tx.paymentRefund.upsert({
        where: {
          transactionId_idempotencyKey: {
            transactionId: txRecord.id,
            idempotencyKey: `razorpay:${refund.id}`,
          },
        },
        create: {
          transactionId: txRecord.id,
          idempotencyKey: `razorpay:${refund.id}`,
          providerRefundId: refund.id,
          amountMinor: verifiedAmount,
          reason:
            mappedRefundStatus === 'FAILED'
              ? 'Razorpay refund failed'
              : mappedRefundStatus === 'PROCESSED'
                ? 'Verified Razorpay refund'
                : 'Razorpay refund initiated',
          status: mappedRefundStatus,
        },
        update: {
          providerRefundId: refund.id,
          amountMinor: verifiedAmount,
          status: mappedRefundStatus,
          ...(mappedRefundStatus === 'PROCESSED'
            ? { reason: 'Verified Razorpay refund' }
            : mappedRefundStatus === 'FAILED'
              ? { reason: 'Razorpay refund failed' }
              : {}),
        },
      });

      const now = new Date();
      if (mappedRefundStatus === 'PROCESSED') {
        const allRefunds = await tx.paymentRefund.findMany({
          where: { transaction: { orderId: order.id }, status: 'PROCESSED' },
          select: { amountMinor: true },
        });
        const processedTotal = allRefunds.reduce((sum, item) => sum + item.amountMinor, 0);
        const isFullRefund = processedTotal >= order.amountMinor || remotePayment.refundStatus === 'full';

        if (isFullRefund) {
          if (order.purpose === 'COURSE' && order.courseId) {
            await tx.enrollment.updateMany({
              where: {
                userId: order.userId,
                courseId: order.courseId,
                purchaseOrderId: order.id,
                accessSource: 'VERIFIED_PURCHASE',
              },
              data: { enrollmentStatus: 'REVOKED' },
            });
          } else if (order.purpose === 'LIVE_SESSION' && order.liveSessionId) {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('live_session_register_' || ${order.liveSessionId}))`;
            await tx.seatReservation.updateMany({
              where: { orderId: order.id, status: { in: ['RESERVED', 'CONFIRMED'] } },
              data: { status: 'CANCELLED' },
            });
            const newerActive = await tx.paymentOrder.findFirst({
              where: {
                userId: order.userId,
                liveSessionId: order.liveSessionId,
                id: { not: order.id },
                status: 'CAPTURED',
                verifiedAt: { not: null },
                fulfilledAt: { not: null },
                transactions: { none: { refunds: { some: { status: 'PROCESSED' } } } },
              },
              select: { id: true },
            });
            if (!newerActive) {
              await tx.liveSessionRegistration.updateMany({
                where: { userId: order.userId, sessionId: order.liveSessionId },
                data: { status: 'CANCELLED', cancelledAt: now },
              });
              await tx.reminderPreference.updateMany({
                where: {
                  userId: order.userId,
                  entityType: 'LIVE_SESSION',
                  entityId: order.liveSessionId,
                  status: 'PENDING',
                },
                data: { status: 'CANCELLED' },
              });
            }
          } else if (order.purpose === 'BOOKING' && order.bookingId) {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('booking_schedule_lock'))`;
            const booking = await tx.booking.findUnique({ where: { id: order.bookingId } });
            if (booking) {
              await tx.booking.update({
                where: { id: booking.id },
                data: {
                  paymentStatus: 'REFUNDED',
                  ...(booking.status === 'CONFIRMED' || booking.status === 'PENDING_PAYMENT'
                    ? {
                        status: 'CANCELLED',
                        cancelledAt: now,
                        cancellationReason: 'Payment refunded',
                        expiresAt: null,
                      }
                    : {}),
                },
              });
              await tx.reminderPreference.updateMany({
                where: {
                  userId: order.userId,
                  entityType: 'BOOKING',
                  entityId: booking.id,
                  status: 'PENDING',
                },
                data: { status: 'CANCELLED' },
              });
            }
          }
        }

        await tx.adminAuditLog.create({
          data: {
            actorUserId: order.userId,
            actorRole: 'USER',
            actionType: isFullRefund ? 'RAZORPAY_REFUND_PROCESSED' : 'RAZORPAY_PARTIAL_REFUND_PROCESSED',
            targetResource: 'PaymentOrder',
            targetId: order.id,
            result: 'SUCCESS',
            requestId: order.id,
            updatedValues: {
              refundId: refund.id,
              amountMinor: verifiedAmount,
              processedTotal,
              fullRefund: isFullRefund,
            },
          },
        });
      }

      const refreshed = await tx.paymentOrder.findUniqueOrThrow({
        where: { id: order.id },
        include: PAYMENT_ORDER_INCLUDE,
      });
      return {
        status: computeOrderPaymentStatus(refreshed, now),
        refundStatus: mappedRefundStatus,
      };
    });
  }
}
