import { BadRequestException, Body, Controller, ForbiddenException, Headers, HttpCode, Post } from '@nestjs/common';
import { IsString, MaxLength } from 'class-validator';
import { PlatformStoreVerifier, proofHash } from './platform-store-verifier.js';
import { CommerceService } from './commerce.service.js';
import { PrismaService } from '../database/prisma.service.js';
import type { Store } from './store-verifier.js';
class AppleNotification { @IsString() @MaxLength(60000) signedPayload!: string; }
@Controller('commerce/notifications')
export class StoreNotificationsController {
  constructor(private readonly stores: PlatformStoreVerifier, private readonly commerce: CommerceService, private readonly db: PrismaService) {}
  @Post('apple') @HttpCode(200)
  async apple(@Body() body: AppleNotification) {
    const event = await this.stores.appleNotification(body.signedPayload);
    return this.process('apple', event.eventId, event.proof, proofHash(body.signedPayload));
  }
  @Post('google') @HttpCode(200)
  async google(@Headers('authorization') auth: string, @Body() body: unknown) {
    await this.stores.authenticateGoogleNotification(auth ?? '');
    const envelope = body as { message?: { data?: unknown; messageId?: unknown } };
    const message = envelope?.message;
    if (typeof message?.data !== 'string' || message.data.length > 60000 || typeof message.messageId !== 'string' || message.messageId.length > 150) throw new BadRequestException();
    let payload: { packageName?: unknown; oneTimeProductNotification?: { purchaseToken?: unknown }; voidedPurchaseNotification?: { purchaseToken?: unknown }; testNotification?: unknown };
    try { payload = JSON.parse(Buffer.from(message.data, 'base64').toString()) as typeof payload; } catch { throw new BadRequestException(); }
    if (!this.stores.packageMatches(payload.packageName)) throw new ForbiddenException();
    if (payload.testNotification) return { test: true };
    const token = payload.oneTimeProductNotification?.purchaseToken ?? payload.voidedPurchaseNotification?.purchaseToken;
    if (typeof token !== 'string' || !token || token.length > 10000) throw new BadRequestException();
    return this.process('google-play', message.messageId, token, proofHash(message.data));
  }
  private async process(store: Store, eventId: string, proof: string, hash: string) {
    // Authentication happens before deduplication. Re-fetch authoritative state, never trust event status.
    const prior = await this.db.paymentWebhookEvent.findUnique({ where: { provider_eventId: { provider: store, eventId } } });
    if (prior) return { duplicate: true };
    const verified = await this.stores.verify(store, proof);
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const bound = uuidRe.test(verified.accountId) ? await this.db.paymentOrder.findUnique({ where: { id: verified.accountId }, select: { userId: true } }) : null;
    const result = await this.commerce.restore(bound?.userId ?? verified.accountId, store, proof);
    // Settlement is independently idempotent. A crash here safely retries without duplicate grants.
    await this.db.paymentWebhookEvent.createMany({ data: { provider: store, eventId, payloadHash: hash, eventType: verified.state, processedAt: new Date() }, skipDuplicates: true });
    return result;
  }
}
