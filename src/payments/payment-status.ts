import { randomUUID } from 'node:crypto';
import type { Prisma } from '../generated/prisma/client.js';

export type DerivedPaymentStatus =
  | 'PENDING'
  | 'CAPTURED'
  | 'FAILED'
  | 'CANCELLED'
  | 'EXPIRED'
  | 'REFUNDED'
  | 'PARTIALLY_REFUNDED'
  | 'RECONCILIATION_REQUIRED';

export interface OrderStatusShape {
  status: string;
  amountMinor: number;
  cancelledAt?: Date | null;
  expiresAt?: Date | null;
  reservation?: { status: string; expiresAt: Date } | null;
  booking?: { status: string; expiresAt?: Date | null } | null;
  transactions?: Array<{
    status?: string;
    refunds?: Array<{ status: string; amountMinor: number }>;
  }>;
}

export function processedRefundMinor(order: OrderStatusShape): number {
  let sum = 0;
  for (const tx of order.transactions ?? []) {
    for (const refund of tx.refunds ?? []) {
      if (refund.status === 'PROCESSED' && Number.isInteger(refund.amountMinor) && refund.amountMinor > 0) {
        sum += refund.amountMinor;
      }
    }
  }
  return sum;
}

export function isOrderReservationExpired(order: OrderStatusShape, now = new Date()): boolean {
  if (order.status !== 'PENDING' || order.cancelledAt != null) return false;
  if (order.reservation) {
    if (order.reservation.status === 'EXPIRED') return true;
    if (order.reservation.status === 'RESERVED' && order.reservation.expiresAt <= now) return true;
  }
  if (order.booking) {
    if (order.booking.status === 'EXPIRED') return true;
    if (order.booking.status === 'PENDING_PAYMENT' && order.booking.expiresAt && order.booking.expiresAt <= now) {
      return true;
    }
  }
  if (order.expiresAt && order.expiresAt <= now) return true;
  return false;
}

export function computeOrderPaymentStatus(
  order: OrderStatusShape,
  now = new Date(),
): DerivedPaymentStatus {
  const refundedMinor = processedRefundMinor(order);
  if (refundedMinor > 0) {
    return refundedMinor >= order.amountMinor ? 'REFUNDED' : 'PARTIALLY_REFUNDED';
  }
  if (order.status === 'CAPTURED') return 'CAPTURED';
  if (order.status === 'RECONCILIATION_REQUIRED') return 'RECONCILIATION_REQUIRED';
  if (order.cancelledAt != null) return 'CANCELLED';
  if (order.status === 'FAILED') return 'FAILED';
  if (isOrderReservationExpired(order, now)) return 'EXPIRED';
  return 'PENDING';
}

export async function createPurchaseReceiptIfMissing(
  tx: Prisma.TransactionClient,
  params: {
    orderId: string;
    userId: string;
    issuedAt: Date;
    title: string;
    amountMinor: number;
    currency: string;
    paymentReference: string;
    taxInformation?: string;
  },
): Promise<void> {
  const existing = await tx.purchaseReceipt.findUnique({
    where: { orderId: params.orderId },
    select: { id: true },
  });
  if (existing) return;
  await tx.purchaseReceipt.create({
    data: {
      orderId: params.orderId,
      number: `CV-${params.issuedAt.getUTCFullYear()}-${randomUUID()}`,
      issuedAt: params.issuedAt,
      title: params.title.slice(0, 200),
      customerLabel: `Customer ${params.userId.slice(-8)}`,
      amountMinor: params.amountMinor,
      currency: params.currency,
      paymentReference: params.paymentReference.slice(0, 200),
      taxInformation: params.taxInformation?.slice(0, 500) || null,
    },
  });
}
