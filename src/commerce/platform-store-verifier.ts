import { ForbiddenException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppStoreServerAPIClient, Environment, SignedDataVerifier } from '@apple/app-store-server-library';
import { GoogleAuth, OAuth2Client } from 'google-auth-library';
import { readFileSync } from 'node:fs';
import { createHash, createPrivateKey } from 'node:crypto';
import { StoreVerifier, type Store, type VerifiedPurchase } from './store-verifier.js';

/** Only two-decimal configured currencies are accepted by this release. */
export function moneyMinor(units: string | undefined, nanos = 0): number {
  if (!/^[0-9]{1,12}$/.test(units ?? '0') || !Number.isInteger(nanos) || nanos < 0 || nanos >= 1e9 || nanos % 10000000 !== 0) throw new ForbiddenException('Unsupported amount precision');
  const amount = Number(units ?? '0') * 100 + nanos / 10000000;
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new ForbiddenException('Invalid amount');
  return amount;
}
@Injectable()
export class PlatformStoreVerifier extends StoreVerifier {
  private apple?: { api: AppStoreServerAPIClient; signatures: SignedDataVerifier };
  private google?: GoogleAuth;
  private mode: string;
  constructor(private readonly config: ConfigService) {
    super();
    this.mode = config.get<string>('STORE_BILLING_MODE') ?? '';
    const enabled = config.get<string>('STORE_BILLING_ENABLED') === 'true';
    if (!enabled || !['sandbox', 'live'].includes(this.mode)) return;
    if (this.mode === 'live' && (config.get<string>('NODE_ENV') !== 'production' || config.get<string>('STORE_BILLING_LIVE_APPROVED') !== 'true')) return;
    if (this.mode === 'sandbox' && config.get<string>('NODE_ENV') === 'production') return;
    try {
      const bundle = config.get<string>('APPLE_BUNDLE_ID');
      const key = config.get<string>('APPLE_IAP_KEY_FILE');
      const keyId = config.get<string>('APPLE_IAP_KEY_ID');
      const issuer = config.get<string>('APPLE_IAP_ISSUER_ID');
      const roots = config.get<string>('APPLE_ROOT_CERT_FILES');
      const appId = Number(config.get<string>('APPLE_APP_ID'));
      if (bundle && key && keyId && issuer && roots && (this.mode !== 'live' || (Number.isSafeInteger(appId) && appId > 0))) {
        const environment = this.mode === 'sandbox' ? Environment.SANDBOX : Environment.PRODUCTION;
        this.apple = { api: new AppStoreServerAPIClient(readFileSync(key, 'utf8'), keyId, issuer, bundle, environment),
          signatures: new SignedDataVerifier(roots.split(';').map(p => readFileSync(p.trim())), true, environment, bundle, config.get<string>('APPLE_APP_ID') ? Number(config.get<string>('APPLE_APP_ID')) : undefined) };
      }
    } catch { this.apple = undefined; }
    // One platform's missing files must not disable the other platform.
    try {
      const credentials = config.get<string>('GOOGLE_PLAY_CREDENTIALS_FILE');
      if (credentials && config.get<string>('GOOGLE_PLAY_PACKAGE_NAME')) {
        const account = JSON.parse(readFileSync(credentials, 'utf8')) as Record<string, unknown>;
        if (account.type !== 'service_account' || typeof account.client_email !== 'string' || typeof account.private_key !== 'string') return;
        createPrivateKey(account.private_key);
        this.google = new GoogleAuth({ keyFile: credentials, scopes: ['https://www.googleapis.com/auth/androidpublisher'] });
      }
    } catch { this.google = undefined; }
  }
  override isAvailable(store: Store): boolean { return store === 'apple' ? !!this.apple : !!this.google; }
  override async verify(store: Store, proof: string): Promise<VerifiedPurchase> {
    try {
      if (store === 'apple') return await this.verifyApple(proof);
      return await this.verifyGoogle(proof);
    } catch (e) {
      if (e instanceof ForbiddenException || e instanceof ServiceUnavailableException) throw e;
      throw new ServiceUnavailableException('Store verification failed; retry later');
    }
  }
  private async verifyApple(proof: string): Promise<VerifiedPurchase> {
    if (!this.apple) throw new ServiceUnavailableException('Apple billing is not configured');
    // StoreKit 2 sends a transaction identifier in serverVerificationData on current Flutter.
    let id: string;
    if (/^[0-9]{1,30}$/.test(proof)) id = proof;
    else id = (await this.apple.signatures.verifyAndDecodeTransaction(proof)).transactionId ?? '';
    if (!id) throw new ForbiddenException('Missing transaction identifier');
    const response = await this.apple.api.getTransactionInfo(id);
    if (!response.signedTransactionInfo) throw new ForbiddenException();
    const tx = await this.apple.signatures.verifyAndDecodeTransaction(response.signedTransactionInfo);
    if (tx.transactionId !== id || !tx.productId || !tx.appAccountToken || tx.quantity !== 1 || tx.inAppOwnershipType !== 'PURCHASED' || !['Non-Consumable', 'Consumable'].includes(tx.type ?? '') || !tx.currency || !Number.isSafeInteger(tx.price) || tx.price! <= 0 || tx.price! % 10 !== 0) throw new ForbiddenException('Unsupported Apple transaction');
    if (tx.revocationPercentage && tx.revocationPercentage !== 100000) throw new ServiceUnavailableException('Partial refund requires reconciliation');
    return { purchasedAt: tx.purchaseDate ? new Date(tx.purchaseDate) : undefined, purchaseKind: tx.type === 'Consumable' ? 'CONSUMABLE' : 'NON_CONSUMABLE', transactionId: id, productId: tx.productId, accountId: tx.appAccountToken.toLowerCase(), amountMinor: tx.price! / 10, currency: tx.currency, state: tx.revocationDate ? 'REFUNDED' : 'PURCHASED' };
  }
  private async verifyGoogle(proof: string): Promise<VerifiedPurchase> {
    if (!this.google) throw new ServiceUnavailableException('Google Play billing is not configured');
    const packageName = this.config.get<string>('GOOGLE_PLAY_PACKAGE_NAME')!;
    const base = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(packageName)}`;
    const client = await this.google.getClient();
    const { data: purchase } = await client.request<{ productLineItem?: { productId?: string; productOfferDetails?: { quantity?: number } }[]; purchaseCompletionTime?: string; orderId?: string; obfuscatedExternalAccountId?: string; testPurchaseContext?: unknown; purchaseStateContext?: { purchaseState?: string } }>({ url: `${base}/purchases/productsv2/tokens/${encodeURIComponent(proof)}`, timeout: 10000 });
    if ((this.mode === 'sandbox') !== !!purchase.testPurchaseContext || purchase.productLineItem?.length !== 1 || !purchase.obfuscatedExternalAccountId) throw new ForbiddenException('Unexpected Google purchase environment or account');
    const productId = purchase.productLineItem[0]?.productId;
    if (!productId || !purchase.orderId) throw new ServiceUnavailableException('Purchase is still pending');
    const { data: order } = await client.request<{ orderId?: string; purchaseToken?: string; state?: string; total?: { units?: string; nanos?: number; currencyCode?: string }; lineItems?: { productId?: string; oneTimePurchaseDetails?: { quantity?: number } }[] }>({ url: `${base}/orders/${encodeURIComponent(purchase.orderId)}`, timeout: 10000 });
    if (order.orderId !== purchase.orderId || order.purchaseToken !== proof || order.lineItems?.length !== 1 || order.lineItems[0]?.productId !== productId || order.lineItems[0]?.oneTimePurchaseDetails?.quantity !== 1 || !order.total?.currencyCode) throw new ForbiddenException('Google order mismatch');
    let state: VerifiedPurchase['state'];
    if (order.state === 'REFUNDED') state = 'REFUNDED';
    else if (order.state === 'PROCESSED' && purchase.purchaseStateContext?.purchaseState === 'PURCHASED') state = 'PURCHASED';
    else if (order.state === 'PENDING') state = 'PENDING';
    else if (order.state === 'CANCELED') state = 'CANCELLED';
    else throw new ServiceUnavailableException('Order requires reconciliation');
    return { purchasedAt: purchase.purchaseCompletionTime ? new Date(purchase.purchaseCompletionTime) : undefined, transactionId: order.orderId, productId, accountId: purchase.obfuscatedExternalAccountId, amountMinor: moneyMinor(order.total.units, order.total.nanos), currency: order.total.currencyCode, state };
  }
  async appleNotification(signedPayload: string): Promise<{ eventId: string; proof: string }> {
    if (!this.apple) throw new ServiceUnavailableException();
    const notification = await this.apple.signatures.verifyAndDecodeNotification(signedPayload);
    if (!notification.notificationUUID || !notification.data?.signedTransactionInfo) throw new ForbiddenException();
    return { eventId: notification.notificationUUID, proof: notification.data.signedTransactionInfo };
  }
  async authenticateGoogleNotification(bearer: string): Promise<void> {
    const audience = this.config.get<string>('GOOGLE_RTDN_AUDIENCE');
    const email = this.config.get<string>('GOOGLE_RTDN_SERVICE_ACCOUNT');
    if (!this.google || !audience || !email || !bearer.startsWith('Bearer ')) throw new ForbiddenException();
    const ticket = await new OAuth2Client().verifyIdToken({ idToken: bearer.slice(7), audience });
    const claims = ticket.getPayload();
    if (claims?.email !== email || !claims.email_verified) throw new ForbiddenException();
  }
  packageMatches(value: unknown) { return typeof value === 'string' && value === this.config.get<string>('GOOGLE_PLAY_PACKAGE_NAME'); }
}
export function proofHash(proof: string) { return createHash('sha256').update(proof).digest('hex'); }
