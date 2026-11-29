import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { inspectMuxConfiguration } from '../mux/mux-config.js';
import { inspectZoomConfiguration } from '../zoom/zoom-config.js';
import { inspectFirebaseConfiguration } from '../notifications/firebase-config.js';
import { inspectRazorpayConfiguration } from '../payments/razorpay-config.js';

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
    const razorpayInspection = inspectRazorpayConfiguration(this.config);

    // 3. Mux Video Delivery
    const muxInspection = inspectMuxConfiguration(this.config);

    // 4. Firebase Push / Messaging
    const firebaseInspection = inspectFirebaseConfiguration(this.config);

    // 5. Zoom Live Sessions
    const zoomInspection = inspectZoomConfiguration(this.config);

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
        status: razorpayInspection.status,
        configured: razorpayInspection.liveExecutionAllowed,
        summary: razorpayInspection.summary,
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
        status: firebaseInspection.status,
        configured: firebaseInspection.status === 'Healthy',
        summary: firebaseInspection.summary,
      },
      {
        key: 'zoom',
        name: 'Zoom Live Classes',
        status: zoomInspection.status,
        configured: zoomInspection.status === 'Healthy',
        summary: zoomInspection.summary,
      },
    ];
  }
}
