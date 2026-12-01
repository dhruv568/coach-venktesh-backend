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
import {
  configuredProvider,
  RAZORPAY_CLIENT_FACTORY,
  type PaymentProvider,
  type RazorpayClientFactory,
} from './provider.js';
import { inspectRazorpayConfiguration } from './razorpay-config.js';

const PAYMENT_ENV_KEYS = [
  'NODE_ENV',
  'PAYMENT_PROVIDER',
  'PAYMENTS_ENABLED',
  'RAZORPAY_KEY_ID',
  'RAZORPAY_KEY_SECRET',
  'RAZORPAY_WEBHOOK_SECRET',
] as const;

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

  history(userId: string) {
    return this.db.paymentOrder.findMany({ where: { userId }, take: 50, orderBy: { createdAt: 'desc' } });
  }

  async get(userId: string, id: string) {
    const order = await this.db.paymentOrder.findFirst({ where: { id, userId } });
    if (!order) throw new NotFoundException();
    return order;
  }

  async create(userId: string, bookingId: string, key: string) {
    const provider = this.provider();
    const result = await this.db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${userId},0))`;
      const existing = await tx.paymentOrder.findUnique({ where: { userId_idempotencyKey: { userId, idempotencyKey: key } } });
      if (existing) {
        if (existing.bookingId !== bookingId || existing.provider !== provider.name || !existing.providerOrderId) {
          throw new ConflictException();
        }
        return { order: existing, fresh: false };
      }
      const recent = await tx.paymentOrder.count({ where: { userId, createdAt: { gte: new Date(Date.now() - 60000) } } });
      if (recent >= 10) throw new HttpException('Too many order requests', 429);
      const booking = await tx.booking.findFirst({ where: { id: bookingId, userId } });
      if (!booking) throw new NotFoundException();
      if (
        booking.status !== 'PENDING_PAYMENT' ||
        booking.paymentStatus !== 'PENDING' ||
        !booking.expiresAt ||
        booking.expiresAt <= new Date() ||
        booking.priceMinorSnapshot <= 0 ||
        booking.currency !== 'INR'
      ) {
        throw new BadRequestException();
      }
      if (await tx.paymentOrder.count({ where: { bookingId, status: { not: 'FAILED' } } })) {
        throw new ConflictException();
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
          provider: provider.name,
        },
      });
      return { order, fresh: true };
    });
    if (!result.fresh) return result.order;
    // Keep the durable receipt on ambiguous network failure; never blindly recreate a gateway order.
    const order = result.order;
    try {
      const providerOrderId = await provider.order(order.id, order.amountMinor, order.currency);
      if (!providerOrderId || typeof providerOrderId !== 'string') {
        throw new ServiceUnavailableException();
      }
      return await this.db.paymentOrder.update({ where: { id: order.id }, data: { providerOrderId } });
    } catch {
      throw new ServiceUnavailableException();
    }
  }

  async verify(userId: string, id: string, payment: string, signature: string) {
    const p = this.provider();
    const order = await this.get(userId, id);
    if (order.purpose !== 'BOOKING' || !order.bookingId || !order.providerOrderId || order.provider !== p.name) {
      throw new BadRequestException();
    }
    p.verifyCheckout(order.providerOrderId, payment, signature);
    return this.settle(p, id, payment);
  }

  async webhook(body: Buffer, signature: string, eventId?: string) {
    const p = this.provider();
    p.verifyWebhook(body, signature);
    const hash = createHash('sha256').update(body).digest('hex');
    let payload: { event?: unknown; payload?: { payment?: { entity?: { order_id?: unknown; id?: unknown } } } };
    try {
      payload = JSON.parse(body.toString()) as typeof payload;
    } catch {
      throw new BadRequestException();
    }
    if (typeof payload?.event !== 'string' || !['payment.captured', 'payment.failed'].includes(payload.event)) {
      return { ignored: true };
    }
    const entity = payload?.payload?.payment?.entity;
    const normalizedEventId = typeof eventId === 'string' && eventId.trim() ? eventId.trim() : hash;
    if (
      !entity ||
      typeof entity.order_id !== 'string' ||
      !entity.order_id ||
      typeof entity.id !== 'string' ||
      !/^pay_[a-zA-Z0-9]+$/.test(entity.id) ||
      normalizedEventId.length > 150
    ) {
      throw new BadRequestException();
    }
    const order = await this.db.paymentOrder.findUnique({
      where: { provider_providerOrderId: { provider: p.name, providerOrderId: entity.order_id } },
    });
    if (!order) throw new NotFoundException();
    return this.settle(p, order.id, entity.id, { eventId: normalizedEventId, hash, type: payload.event });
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

    return this.db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('booking_schedule_lock'))`;
      const o = await tx.paymentOrder.findUniqueOrThrow({ where: { id } });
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
        throw new ForbiddenException();
      }
      if (!['captured', 'failed'].includes(remote.status)) {
        throw new ConflictException();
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
        if (!entry.count) return { status: o.status };
      }

      const captured = remote.status === 'captured';
      const prior = await tx.paymentTransaction.findUnique({
        where: { provider_providerPaymentId: { provider: p.name, providerPaymentId: payment } },
      });
      if (prior && prior.orderId !== id) {
        throw new ForbiddenException();
      }
      if (prior?.status === 'CAPTURED') return { status: o.status };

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
      if (!captured) return { status: o.status }; // Another payment attempt can still capture the same order.

      const b = o.bookingId
        ? await tx.booking.findUnique({
            where: { id: o.bookingId },
            include: { service: { select: { title: true } } },
          })
        : null;
      let eligible = false;
      if (
        o.purpose === 'BOOKING' &&
        b &&
        b.userId === o.userId &&
        b.status === 'PENDING_PAYMENT' &&
        b.paymentStatus === 'PENDING' &&
        b.expiresAt &&
        b.expiresAt > new Date() &&
        b.priceMinorSnapshot === remote.amount &&
        b.currency === remote.currency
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
      const confirmed =
        eligible &&
        b &&
        (
          await tx.booking.updateMany({
            where: { id: b.id, status: 'PENDING_PAYMENT', paymentStatus: 'PENDING', expiresAt: { gt: new Date() } },
            data: { status: 'CONFIRMED', paymentStatus: 'PAID', expiresAt: null },
          })
        ).count === 1;
      const status = confirmed ? 'CAPTURED' : 'RECONCILIATION_REQUIRED';
      await tx.paymentOrder.update({
        where: { id },
        data: { status, verifiedAt: new Date(), ...(confirmed ? { fulfilledAt: new Date() } : {}) },
      });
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
      return { status };
    });
  }
}
