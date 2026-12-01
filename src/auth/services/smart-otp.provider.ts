import {
  BadRequestException,
  HttpException,
  HttpStatus,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

const OTP_REQUEST_TIMEOUT_MS = 8000;

export class SmartOtpProvider {
  constructor(
    private readonly config: ConfigService,
    private readonly transport: typeof fetch = fetch,
  ) {}

  private mobile(phone: string): string {
    if (!/^\+91[6-9]\d{9}$/.test(phone)) {
      throw new BadRequestException('Indian mobile number required');
    }
    return phone.slice(3);
  }

  private readConfigValue(key: string): string {
    return (this.config.get<string>(key) ?? '').trim();
  }

  private async post(action: 'send' | 'verify', data: Record<string, unknown>) {
    const url = `https://sms-otp.myprofunnels.co.in/dev/otp/${action}`;
    const configured = this.readConfigValue(
      action === 'send' ? 'MYPROFUNNELS_OTP_API_URL' : 'MYPROFUNNELS_OTP_VERIFY_URL',
    ).replace(/\/+$/, '');
    const key = this.readConfigValue('MYPROFUNNELS_SMS_API_KEY');
    const smsProvider = this.readConfigValue('SMS_PROVIDER').toLowerCase();

    if (configured !== url || !key || smsProvider !== 'myprofunnels') {
      throw new ServiceUnavailableException({
        code: 'OTP_SERVICE_UNAVAILABLE',
        message: 'SMS verification service is temporarily unavailable. Please try again shortly.',
      });
    }

    let response: Response;
    try {
      response = await this.transport(url, {
        method: 'POST',
        headers: { Authorization: key, 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
        redirect: 'error',
        signal: AbortSignal.timeout(OTP_REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new ServiceUnavailableException({
        code: 'OTP_SERVICE_UNAVAILABLE',
        message: 'Verification service timed out. Please try again in a moment.',
      });
    }

    const result = (await response.json().catch(() => null)) as Record<string, unknown> | null;

    if (response.status === 429 || result?.['status_code'] === 429) {
      throw new HttpException(
        {
          code: 'OTP_RATE_LIMITED',
          message: 'Too many verification requests. Please wait a minute before trying again.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    if (action === 'verify') {
      const providerMsg = typeof result?.['message'] === 'string' ? result['message'] : '';
      const credentialErrorPattern = /api\s*key|credential|token|template|otp_id|permission|unauthorized|forbidden/i;

      // HTTP 401/403 from the SMS API indicates gateway credentials or authorization failed, NOT wrong user OTP.
      if (response.status === 401 || response.status === 403) {
        throw new ServiceUnavailableException({
          code: 'OTP_SERVICE_UNAVAILABLE',
          message: 'Verification service is temporarily unavailable. Please try again shortly.',
        });
      }
      if ([400, 404, 410, 422].includes(response.status)) {
        if (credentialErrorPattern.test(providerMsg)) {
          throw new ServiceUnavailableException({
            code: 'OTP_SERVICE_UNAVAILABLE',
            message: 'Verification service is temporarily unavailable. Please try again shortly.',
          });
        }
        throw new UnauthorizedException({
          code: /expir/i.test(providerMsg) ? 'OTP_EXPIRED' : 'OTP_INVALID',
          message: /expir/i.test(providerMsg)
            ? 'Your verification code has expired. Please request a new code.'
            : 'Invalid or expired verification code. Please check the code or request a new one.',
        });
      }
      if (response.status !== 200 || !result || typeof result !== 'object') {
        throw new ServiceUnavailableException({
          code: 'OTP_SERVICE_UNAVAILABLE',
          message: 'Verification service is temporarily unavailable. Please try again shortly.',
        });
      }
      if (result['return'] === false) {
        const bodyStatus = typeof result['status_code'] === 'number' ? result['status_code'] : undefined;
        if (bodyStatus === 401 || bodyStatus === 403 || credentialErrorPattern.test(providerMsg)) {
          throw new ServiceUnavailableException({
            code: 'OTP_SERVICE_UNAVAILABLE',
            message: 'Verification service is temporarily unavailable. Please try again shortly.',
          });
        }
        if (/expir/i.test(providerMsg)) {
          throw new UnauthorizedException({
            code: 'OTP_EXPIRED',
            message: 'Your verification code has expired. Please request a new code.',
          });
        }
        throw new UnauthorizedException({
          code: 'OTP_INVALID',
          message: 'Invalid verification code. Please check the 6-digit code and try again.',
        });
      }
      if (result['return'] !== true || result['status_code'] !== 200) {
        throw new ServiceUnavailableException({
          code: 'OTP_SERVICE_UNAVAILABLE',
          message: 'Verification service is temporarily unavailable. Please try again shortly.',
        });
      }
      return result;
    }

    if (
      response.status !== 200 ||
      !result ||
      typeof result !== 'object' ||
      result['return'] !== true ||
      result['status_code'] !== 200
    ) {
      throw new ServiceUnavailableException({
        code: 'OTP_SERVICE_UNAVAILABLE',
        message: 'SMS verification service is temporarily unavailable. Please try again shortly.',
      });
    }
    return result;
  }

  async send(phone: string): Promise<string> {
    const id = this.readConfigValue('MYPROFUNNELS_OTP_ID');
    const otpLength = this.readConfigValue('MYPROFUNNELS_OTP_LENGTH') || '6';
    const otpExpiry = this.readConfigValue('MYPROFUNNELS_OTP_EXPIRY') || '5';
    if (!id || otpLength !== '6' || otpExpiry !== '5') {
      throw new ServiceUnavailableException({
        code: 'OTP_SERVICE_UNAVAILABLE',
        message: 'SMS verification service is temporarily unavailable. Please try again shortly.',
      });
    }
    const result = await this.post('send', {
      mobile: this.mobile(phone),
      otp_id: id,
      otp_expiry: 5,
      otp_length: 6,
    });
    const reqId = result['request_id'];
    if (typeof reqId !== 'string' || !reqId.trim() || reqId.length > 256) {
      throw new ServiceUnavailableException({
        code: 'OTP_SERVICE_UNAVAILABLE',
        message: 'SMS verification service is temporarily unavailable. Please try again shortly.',
      });
    }
    return reqId;
  }

  async verify(phone: string, otp: string) {
    if (!/^\d{6}$/.test(otp)) {
      throw new UnauthorizedException({
        code: 'OTP_INVALID',
        message: 'Enter a valid 6-digit verification code.',
      });
    }
    await this.post('verify', { mobile: this.mobile(phone), otp });
  }
}
