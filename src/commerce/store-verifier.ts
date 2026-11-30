import { ForbiddenException, Injectable, ServiceUnavailableException } from '@nestjs/common';
export type Store = 'google-play' | 'apple';
export interface VerifiedPurchase {
  purchaseKind?: 'CONSUMABLE' | 'NON_CONSUMABLE';
  purchasedAt?: Date;
  transactionId: string; productId: string; accountId: string;
  amountMinor: number; currency: string;
  state: 'PURCHASED' | 'PENDING' | 'CANCELLED' | 'REFUNDED';
}
/** Implementations must authenticate with the store, validate app/environment and bind the account.
 * No client amount, status or decoded-but-unverified JWS may become a VerifiedPurchase. */
export abstract class StoreVerifier {
  readonly available: boolean = false;
  isAvailable(_store: Store): boolean { return this.available; }
  abstract verify(store: Store, proof: string): Promise<VerifiedPurchase>;
}
@Injectable()
export class UnconfiguredStoreVerifier extends StoreVerifier {
  async verify(_store: Store, _proof: string): Promise<never> {
    throw new ServiceUnavailableException('Store verification is not configured; no payment or access was confirmed');
  }
}
/** Test injection only; deliberately absent from the application module. */
export class SimulatedStoreVerifier extends StoreVerifier {
  override readonly available = true;
  constructor(private readonly purchases: ReadonlyMap<string, VerifiedPurchase>) {
    super();
    if (process.env.NODE_ENV !== 'test') throw new Error('Simulated billing is test-only');
  }
  async verify(_store: Store, proof: string) {
    const result = this.purchases.get(proof);
    if (!result) throw new ForbiddenException('Invalid store proof');
    return { ...result };
  }
}
