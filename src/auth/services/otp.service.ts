import { SmartOtpProvider } from './smart-otp.provider.js';
import { randomInt, createHash, timingSafeEqual } from 'node:crypto';
import { Injectable, HttpException, HttpStatus, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../database/prisma.service.js';

export interface OtpChallengeResult { challengeId: string; expiresAt: string; resendAt: string; devOtp?: string }
export interface VerifiedChallenge { phone: string; metadata?: { signUp?: boolean; name?: string; email?: string } | null }

@Injectable()
export class OtpService {
  private readonly provider?: SmartOtpProvider;
  private readonly isTest: boolean;
  constructor(private readonly database: PrismaService, config: ConfigService) {
    const env = config.getOrThrow<string>('NODE_ENV');
    this.isTest = env === 'test'; if (!this.isTest) this.provider = new SmartOtpProvider(config);
  }
  private hashCode(id: string, code: string) { return createHash('sha256').update(`${id}:${code}`).digest('hex'); }
  async createChallenge(phone: string, metadata?: VerifiedChallenge['metadata']): Promise<OtpChallengeResult> {
    const result = await this.database.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`otp-request:${phone}`}, 0))`;
      const now = new Date();
      if(this.provider) {
        const latest=await tx.otpChallenge.findFirst({where:{phone},orderBy:{createdAt:'desc'}});
        const recent=await tx.otpChallenge.count({where:{phone,createdAt:{gt:new Date(now.getTime()-3600000)}}});
        if((latest && latest.resendAt>now)||recent>=5) throw new HttpException('Request limit reached',429);
      }
      const existing = await tx.otpChallenge.findFirst({ where: { phone, consumedAt: null, expiresAt: { gt: now }, resendAt: { gt: now } }, orderBy: { createdAt: 'desc' } });
      if (existing) throw new HttpException('Please wait before requesting another code', HttpStatus.TOO_MANY_REQUESTS);
      // Resending revokes older challenges. The hash is finalized before commit.
      await tx.otpChallenge.updateMany({ where: { phone, consumedAt: null }, data: { consumedAt: now } });
      if(this.provider) {
        const expiresAt=new Date(now.getTime()+300000), resendAt=new Date(now.getTime()+60000);
        const challenge=await tx.otpChallenge.create({data:{phone,codeHash:'unavailable',expiresAt,resendAt}});
        try {
          const providerRequestId=await this.provider.send(phone);
          await tx.otpChallenge.update({where:{id:challenge.id},data:{codeHash:'smart-otp',metadata:{...metadata,providerRequestId}}});
          return {challengeId:challenge.id,expiresAt:expiresAt.toISOString(),resendAt:resendAt.toISOString()};
        } catch(error) {
          await tx.otpChallenge.update({where:{id:challenge.id},data:{consumedAt:new Date()}});
          return {error};
        }
      }
      const code = randomInt(100000, 1000000).toString();
      const expiresAt = new Date(now.getTime() + 300000), resendAt = new Date(now.getTime() + 30000);
      const challenge = await tx.otpChallenge.create({ data: { phone, codeHash: 'pending', expiresAt, resendAt, metadata: metadata ? JSON.parse(JSON.stringify(metadata)) : undefined } });
      await tx.otpChallenge.update({ where: { id: challenge.id }, data: { codeHash: this.hashCode(challenge.id, code) } });
      return { challengeId: challenge.id, expiresAt: expiresAt.toISOString(), resendAt: resendAt.toISOString(), ...(this.isTest ? { devOtp: code } : {}) };
    }, {timeout:10000});
    if ('error' in result) throw result.error;
    return result;
  }
  async verifyChallenge(challengeId: string, code: string): Promise<VerifiedChallenge> {
    const result = await this.database.$transaction(async tx => {
      if(this.provider) {
        const target=await tx.otpChallenge.findUnique({where:{id:challengeId},select:{phone:true}});
        if(!target) throw new UnauthorizedException();
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'otp-request:'+target.phone}, 0))`;
      }
      // A row lock serializes attempt counting and one-time consumption across processes.
      await tx.$executeRaw`SELECT id FROM otp_challenges WHERE id = ${challengeId}::uuid FOR UPDATE`;
      try {
        const challenge = await tx.otpChallenge.findUnique({ where: { id: challengeId } });
        if (!challenge || challenge.consumedAt) throw new UnauthorizedException('Invalid or expired verification challenge');
        const now = new Date();
        if (now >= challenge.expiresAt) throw new UnauthorizedException('Verification code has expired');
        if (challenge.attempts >= challenge.maxAttempts) throw new UnauthorizedException('Maximum verification attempts exceeded');
        if(this.provider) {
          if(challenge.codeHash!=='smart-otp') throw new UnauthorizedException();
          await tx.otpChallenge.update({where:{id:challengeId},data:{attempts:{increment:1}}});
          try { await this.provider.verify(challenge.phone,code); } catch(error) { return {error}; }
          if(new Date()>=challenge.expiresAt) throw new UnauthorizedException();
        } else {
        const expected = Buffer.from(challenge.codeHash, 'hex'), candidate = Buffer.from(this.hashCode(challengeId, code), 'hex');
        if (expected.length !== candidate.length || !timingSafeEqual(expected, candidate)) {
          await tx.otpChallenge.update({ where: { id: challengeId }, data: { attempts: { increment: 1 } } });
          throw new UnauthorizedException('Invalid verification code');
        }
        }
        await tx.otpChallenge.update({ where: { id: challengeId }, data: { consumedAt: now } });
        return { phone: challenge.phone, metadata: challenge.metadata as VerifiedChallenge['metadata'] };
      } catch (error) {
        // Return expected rejection so failed-attempt increments commit, then throw outside.
        if (error instanceof UnauthorizedException) return { error };
        throw error;
      }
    }, { timeout: 10000 });
    if ('error' in result) throw result.error;
    return result;
  }
}


