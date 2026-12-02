import { createHmac, timingSafeEqual } from 'node:crypto';
import Razorpay from 'razorpay';
import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { inspectRazorpayConfiguration, normalizePaymentProviderName } from './razorpay-config.js';

export function signatureMatches(bytes: Buffer | string, signature: string, secret: string): boolean {
  if (!secret || typeof signature !== 'string' || !/^[0-9a-f]{64}$/.test(signature)) return false;
  return timingSafeEqual(createHmac('sha256', secret).update(bytes).digest(), Buffer.from(signature, 'hex'));
}

export interface PaymentProvider {
  name: string;
  readonly keyId?: string;
  order(reference: string, amount: number, currency: string): Promise<string>;
  verifyCheckout(order: string, payment: string, signature: string): void;
  verifyWebhook(body: Buffer, signature: string): void;
  fetch(payment: string): Promise<{
    order: string;
    payment: string;
    amount: number;
    currency: string;
    status: string;
    refundStatus?: string;
    amountRefunded?: number;
  }>;
  fetchRefund?(
    refundId: string,
    paymentId?: string,
  ): Promise<{
    id: string;
    paymentId: string;
    amount: number;
    currency: string;
    status: string;
  } | null>;
}

export interface RazorpayClientLike {
  orders: {
    create(params: {
      receipt: string;
      amount: number;
      currency: string;
      partial_payment?: boolean;
    }): Promise<{ id: string }>;
  };
  payments: {
    fetch(paymentId: string): Promise<{
      id: string;
      order_id?: string | null;
      amount: number | string;
      currency: string;
      status: string;
      captured?: boolean;
      refund_status?: string | null;
      amount_refunded?: number | string | null;
    }>;
  };
  refunds?: {
    fetch(
      refundId: string,
      params?: { payment_id?: string },
    ): Promise<{
      id: string;
      payment_id?: string | null;
      amount: number | string;
      currency?: string | null;
      status: string;
    }>;
  };
}

export type RazorpayClientFactory = (opts: { key_id: string; key_secret: string }) => RazorpayClientLike;

export const RAZORPAY_CLIENT_FACTORY = Symbol('RAZORPAY_CLIENT_FACTORY');

const DEFAULT_GATEWAY_TIMEOUT_MS = 10_000;

async function withGatewayTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new ServiceUnavailableException({
                code: 'PAYMENT_GATEWAY_UNAVAILABLE',
                message: 'Payment provider timed out. Please retry.',
              }),
            ),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class MockProvider implements PaymentProvider {
  name = 'mock';
  async order(reference: string) { return 'mock_' + reference; }
  verifyCheckout(): never { throw new ForbiddenException(); }
  verifyWebhook(): never { throw new ForbiddenException(); }
  async fetch(): Promise<never> { throw new ForbiddenException(); }
}

abstract class RazorpayGatewayProvider implements PaymentProvider {
  abstract readonly name: string;
  readonly keyId: string;
  private readonly sdk: RazorpayClientLike;

  protected constructor(
    mode: 'sandbox' | 'live',
    id: string,
    private readonly secret: string,
    private readonly webhookSecret: string,
    factory?: RazorpayClientFactory,
    private readonly timeoutMs = DEFAULT_GATEWAY_TIMEOUT_MS,
  ) {
    const pattern = mode === 'live' ? /^rzp_live_[A-Za-z0-9]+$/ : /^rzp_test_[A-Za-z0-9]+$/;
    if (!pattern.test(id) || !secret || !webhookSecret) {
      throw new ServiceUnavailableException({
        code: 'PAYMENT_GATEWAY_UNAVAILABLE',
        message: 'Razorpay credentials are invalid or incomplete.',
      });
    }
    if (mode === 'live' && (secret === webhookSecret || id === secret || id === webhookSecret)) {
      throw new ServiceUnavailableException({
        code: 'PAYMENT_GATEWAY_UNAVAILABLE',
        message: 'Razorpay API secrets must be distinct.',
      });
    }
    this.keyId = id;
    this.sdk = factory
      ? factory({ key_id: id, key_secret: secret })
      : (new Razorpay({ key_id: id, key_secret: secret }) as unknown as RazorpayClientLike);
  }

  async order(reference: string, amount: number, currency: string): Promise<string> {
    if (!reference || reference.length > 40 || !Number.isInteger(amount) || amount <= 0 || currency !== 'INR') {
      throw new ServiceUnavailableException();
    }
    try {
      const result = await withGatewayTimeout(
        this.sdk.orders.create({ receipt: reference, amount, currency, partial_payment: false }),
        this.timeoutMs,
      );
      if (!result || typeof result.id !== 'string' || !/^order_[A-Za-z0-9]+$/.test(result.id)) {
        throw new ServiceUnavailableException({
          code: 'PAYMENT_GATEWAY_UNAVAILABLE',
          message: 'Payment provider returned an invalid order reference.',
        });
      }
      return result.id;
    } catch (err) {
      if (err instanceof ServiceUnavailableException) throw err;
      throw new ServiceUnavailableException({
        code: 'PAYMENT_GATEWAY_UNAVAILABLE',
        message: 'Payment provider order creation failed',
      });
    }
  }

  verifyCheckout(order: string, payment: string, signature: string): void {
    if (!order || !payment || !signatureMatches(`${order}|${payment}`, signature, this.secret)) {
      throw new ForbiddenException({
        code: 'PAYMENT_SIGNATURE_INVALID',
        message: 'Payment signature verification failed.',
      });
    }
  }

  verifyWebhook(body: Buffer, signature: string): void {
    if (!signatureMatches(body, signature, this.webhookSecret)) {
      throw new ForbiddenException({
        code: 'PAYMENT_SIGNATURE_INVALID',
        message: 'Webhook signature verification failed.',
      });
    }
  }

  async fetch(payment: string) {
    if (!/^pay_[a-zA-Z0-9]+$/.test(payment)) {
      throw new ForbiddenException();
    }
    try {
      const result = await withGatewayTimeout(this.sdk.payments.fetch(payment), this.timeoutMs);
      if (!result || typeof result.id !== 'string') {
        throw new ServiceUnavailableException();
      }
      const rawStatus = String(result.status ?? '');
      // Guard against gateway anomalies where status==='captured' but captured boolean is explicitly false.
      const normalizedStatus =
        rawStatus === 'captured' && result.captured === false ? 'authorized' : rawStatus;
      return {
        order: typeof result.order_id === 'string' ? result.order_id : '',
        payment: result.id,
        amount: Number(result.amount),
        currency: String(result.currency ?? ''),
        status: normalizedStatus,
        ...(typeof result.refund_status === 'string' ? { refundStatus: result.refund_status } : {}),
        ...(result.amount_refunded !== undefined && result.amount_refunded !== null
          ? { amountRefunded: Number(result.amount_refunded) }
          : {}),
      };
    } catch (err) {
      if (err instanceof ServiceUnavailableException) throw err;
      throw new ServiceUnavailableException('Payment provider verification failed');
    }
  }

  async fetchRefund(refundId: string, paymentId?: string) {
    if (!/^rfnd_[A-Za-z0-9]+$/.test(refundId)) {
      throw new ForbiddenException();
    }
    if (!this.sdk.refunds?.fetch) {
      return null;
    }
    try {
      const result = await withGatewayTimeout(
        this.sdk.refunds.fetch(refundId, paymentId ? { payment_id: paymentId } : undefined),
        this.timeoutMs,
      );
      if (!result || typeof result.id !== 'string') {
        throw new ServiceUnavailableException();
      }
      return {
        id: result.id,
        paymentId: typeof result.payment_id === 'string' ? result.payment_id : '',
        amount: Number(result.amount),
        currency: String(result.currency ?? ''),
        status: String(result.status ?? ''),
      };
    } catch (err) {
      if (err instanceof ServiceUnavailableException || err instanceof ForbiddenException) throw err;
      throw new ServiceUnavailableException('Payment provider refund verification failed');
    }
  }
}

export class SandboxProvider extends RazorpayGatewayProvider {
  readonly name = 'razorpay-test';
  constructor(
    id: string,
    secret: string,
    webhookSecret: string,
    factory?: RazorpayClientFactory,
    timeoutMs?: number,
  ) {
    super('sandbox', id, secret, webhookSecret, factory, timeoutMs);
  }
}

export class LiveRazorpayProvider extends RazorpayGatewayProvider {
  readonly name = 'razorpay';
  constructor(
    id: string,
    secret: string,
    webhookSecret: string,
    factory?: RazorpayClientFactory,
    timeoutMs?: number,
  ) {
    super('live', id, secret, webhookSecret, factory, timeoutMs);
  }
}

export function configuredProvider(env: NodeJS.ProcessEnv, factory?: RazorpayClientFactory): PaymentProvider {
  const inspection = inspectRazorpayConfiguration(env);
  if (!inspection.enabled) {
    throw new ServiceUnavailableException({
      code: 'PAYMENT_GATEWAY_DISABLED',
      message: 'Service Unavailable: payment gateway is not active',
    });
  }

  const providerName = normalizePaymentProviderName(env.PAYMENT_PROVIDER ?? '');
  if (inspection.environment === 'production') {
    if (!inspection.liveExecutionAllowed || inspection.mode !== 'live' || providerName !== 'razorpay') {
      throw new ServiceUnavailableException({
        code: 'PAYMENT_GATEWAY_UNAVAILABLE',
        message: 'Service Unavailable: payment gateway configuration is incomplete',
      });
    }
    return new LiveRazorpayProvider(
      (env.RAZORPAY_KEY_ID ?? '').trim(),
      (env.RAZORPAY_KEY_SECRET ?? '').trim(),
      (env.RAZORPAY_WEBHOOK_SECRET ?? '').trim(),
      factory,
    );
  }

  if (inspection.keyIdPrefix === 'rzp_live_' || providerName === 'razorpay') {
    throw new ServiceUnavailableException({
      code: 'PAYMENT_GATEWAY_UNAVAILABLE',
      message: 'Service Unavailable: live payment gateway is not allowed in this environment',
    });
  }
  if (providerName === 'mock') {
    return new MockProvider();
  }
  if (!inspection.liveExecutionAllowed || inspection.mode !== 'sandbox' || providerName !== 'razorpay-test') {
    throw new ServiceUnavailableException({
      code: 'PAYMENT_GATEWAY_UNAVAILABLE',
      message: 'Service Unavailable: payment gateway configuration is incomplete',
    });
  }
  return new SandboxProvider(
    (env.RAZORPAY_KEY_ID ?? '').trim(),
    (env.RAZORPAY_KEY_SECRET ?? '').trim(),
    (env.RAZORPAY_WEBHOOK_SECRET ?? '').trim(),
    factory,
  );
}
