import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { inspectMuxConfiguration } from '../mux/mux-config.js';

export type HealthStatusLevel = 'Healthy' | 'Degraded' | 'Unavailable' | 'Not Configured';

export interface IntegrationHealthItem {
  key: 'otp' | 'razorpay' | 'mux' | 'firebase' | 'zoom';
  name: string;
  status: HealthStatusLevel;
  configured: boolean;
  summary: string;
}

@Injectable()
export class IntegrationsHealthService {
  constructor(private readonly config: ConfigService) {}

  private hasNonEmpty(key: string): boolean {
    const val = this.config.get<string>(key) ?? process.env[key];
    return typeof val === 'string' && val.trim().length > 0;
  }

  private valueOf(key: string): string {
    return (this.config.get<string>(key) ?? process.env[key] ?? '').trim();
  }

  getIntegrationsHealth(): IntegrationHealthItem[] {
    // 1. OTP Provider (MyProFunnels Smart OTP)
    const smsProvider = this.valueOf('SMS_PROVIDER');
    const otpKeysPresent =
      this.hasNonEmpty('MYPROFUNNELS_SMS_API_KEY') &&
      this.hasNonEmpty('MYPROFUNNELS_OTP_ID') &&
      this.hasNonEmpty('MYPROFUNNELS_OTP_API_URL') &&
      this.hasNonEmpty('MYPROFUNNELS_OTP_VERIFY_URL');
    const otpAnyPresent =
      this.hasNonEmpty('MYPROFUNNELS_SMS_API_KEY') || this.hasNonEmpty('MYPROFUNNELS_OTP_ID');
    const otpStatus: HealthStatusLevel =
      smsProvider === 'myprofunnels' && otpKeysPresent
        ? 'Healthy'
        : otpAnyPresent
          ? 'Degraded'
          : 'Not Configured';

    // 2. Razorpay Payments
    const paymentsEnabled = this.valueOf('PAYMENTS_ENABLED') === 'true';
    const paymentProvider = this.valueOf('PAYMENT_PROVIDER');
    const razorpayId = this.valueOf('RAZORPAY_KEY_ID');
    const razorpayConfigured =
      this.hasNonEmpty('RAZORPAY_KEY_ID') &&
      this.hasNonEmpty('RAZORPAY_KEY_SECRET') &&
      this.hasNonEmpty('RAZORPAY_WEBHOOK_SECRET');
    const razorpayAny =
      this.hasNonEmpty('RAZORPAY_KEY_ID') ||
      this.hasNonEmpty('RAZORPAY_KEY_SECRET') ||
      this.hasNonEmpty('RAZORPAY_WEBHOOK_SECRET');
    let razorpayStatus: HealthStatusLevel = 'Not Configured';
    let razorpaySummary = 'Live payments are disabled and Razorpay keys are not configured.';
    if (paymentsEnabled && paymentProvider === 'razorpay-test' && razorpayConfigured) {
      razorpayStatus = /^rzp_test_/.test(razorpayId) ? 'Healthy' : 'Degraded';
      razorpaySummary =
        razorpayStatus === 'Healthy'
          ? 'Razorpay sandbox test mode is configured.'
          : 'Razorpay sandbox key format requires verification.';
    } else if (razorpayAny) {
      razorpayStatus = 'Degraded';
      razorpaySummary = 'Partial Razorpay configuration present; live payments remain disabled.';
    }

    // 3. Mux Video Delivery
    const muxInspection = inspectMuxConfiguration(this.config);

    // 4. Firebase Push / Messaging
    const firebaseAll =
      this.hasNonEmpty('FIREBASE_PROJECT_ID') &&
      this.hasNonEmpty('FIREBASE_CLIENT_EMAIL') &&
      this.hasNonEmpty('FIREBASE_PRIVATE_KEY');
    const firebaseAny =
      this.hasNonEmpty('FIREBASE_PROJECT_ID') ||
      this.hasNonEmpty('FIREBASE_CLIENT_EMAIL') ||
      this.hasNonEmpty('FIREBASE_PRIVATE_KEY');

    // 5. Zoom Live Sessions
    const zoomAll =
      this.hasNonEmpty('ZOOM_ACCOUNT_ID') &&
      this.hasNonEmpty('ZOOM_CLIENT_ID') &&
      this.hasNonEmpty('ZOOM_CLIENT_SECRET');
    const zoomAny =
      this.hasNonEmpty('ZOOM_ACCOUNT_ID') ||
      this.hasNonEmpty('ZOOM_CLIENT_ID') ||
      this.hasNonEmpty('ZOOM_CLIENT_SECRET');

    return [
      {
        key: 'otp',
        name: 'SMS OTP Provider',
        status: otpStatus,
        configured: otpStatus === 'Healthy',
        summary:
          otpStatus === 'Healthy'
            ? 'Smart OTP provider credentials configured.'
            : otpStatus === 'Degraded'
              ? 'Partial OTP provider settings detected.'
              : 'SMS OTP provider keys are not configured.',
      },
      {
        key: 'razorpay',
        name: 'Razorpay Payments',
        status: razorpayStatus,
        configured: razorpayConfigured && paymentsEnabled,
        summary: razorpaySummary,
      },
      {
        key: 'mux',
        name: 'Mux Video Streaming',
        status: muxInspection.status,
        configured: muxInspection.status === 'Healthy',
        summary: muxInspection.summary,
      },
      {
        key: 'firebase',
        name: 'Firebase Notifications',
        status: firebaseAll ? 'Healthy' : firebaseAny ? 'Degraded' : 'Not Configured',
        configured: firebaseAll,
        summary: firebaseAll
          ? 'Firebase service account configured.'
          : firebaseAny
            ? 'Partial Firebase settings detected.'
            : 'Firebase push notifications not configured yet.',
      },
      {
        key: 'zoom',
        name: 'Zoom Live Classes',
        status: zoomAll ? 'Healthy' : zoomAny ? 'Degraded' : 'Not Configured',
        configured: zoomAll,
        summary: zoomAll
          ? 'Zoom OAuth credentials configured.'
          : zoomAny
            ? 'Partial Zoom credentials detected.'
            : 'Zoom integration not configured yet.',
      },
    ];
  }
}
