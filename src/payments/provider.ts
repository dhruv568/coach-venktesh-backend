import { createHmac, timingSafeEqual } from 'node:crypto';
import Razorpay from 'razorpay';
import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';

export function signatureMatches(bytes: Buffer | string, signature: string, secret: string): boolean {
  if (!secret || !/^[0-9a-f]{64}$/.test(signature)) return false;
  return timingSafeEqual(createHmac('sha256', secret).update(bytes).digest(), Buffer.from(signature, 'hex'));
}

export interface PaymentProvider {
  name: string;
  order(reference: string, amount: number, currency: string): Promise<string>;
  verifyCheckout(order: string, payment: string, signature: string): void;
  verifyWebhook(body: Buffer, signature: string): void;
  fetch(payment: string): Promise<{order: string; payment: string; amount: number; currency: string; status: string}>;
}

export class MockProvider implements PaymentProvider {
  name = 'mock';
  async order(reference: string) { return 'mock_' + reference; }
  verifyCheckout(): never { throw new ForbiddenException(); }
  verifyWebhook(): never { throw new ForbiddenException(); }
  async fetch(): Promise<never> { throw new ForbiddenException(); }
}

export class SandboxProvider implements PaymentProvider {
  name = 'razorpay-test';
  private readonly sdk: Razorpay;
  constructor(id: string, private readonly secret: string, private readonly webhookSecret: string) {
    if (!/^rzp_test_[A-Za-z0-9]+$/.test(id) || !secret || !webhookSecret) throw new ServiceUnavailableException();
    this.sdk = new Razorpay({ key_id: id, key_secret: secret });
  }
  async order(reference: string, amount: number, currency: string) {
    const result = await this.sdk.orders.create({ receipt: reference, amount, currency });
    return result.id;
  }
  verifyCheckout(order: string, payment: string, signature: string) {
    if (!signatureMatches(order + '|' + payment, signature, this.secret)) throw new ForbiddenException();
  }
  verifyWebhook(body: Buffer, signature: string) {
    if (!signatureMatches(body, signature, this.webhookSecret)) throw new ForbiddenException();
  }
  async fetch(payment: string) {
    const result = await this.sdk.payments.fetch(payment);
    return {order:result.order_id, payment:result.id, amount:Number(result.amount), currency:result.currency, status:result.status};
  }
}

export function configuredProvider(env: NodeJS.ProcessEnv): PaymentProvider {
  if (env.NODE_ENV === 'production' || env.PAYMENTS_ENABLED !== 'true') throw new ServiceUnavailableException();
  if (env.PAYMENT_PROVIDER === 'mock') return new MockProvider();
  if (env.PAYMENT_PROVIDER !== 'razorpay-test') throw new ServiceUnavailableException();
  return new SandboxProvider(env.RAZORPAY_KEY_ID ?? '', env.RAZORPAY_KEY_SECRET ?? '', env.RAZORPAY_WEBHOOK_SECRET ?? '');
}
