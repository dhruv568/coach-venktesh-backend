import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { inspectMuxConfiguration } from '../mux/mux-config.js';
import { inspectZoomConfiguration } from '../zoom/zoom-config.js';
import { inspectFirebaseConfiguration } from '../notifications/firebase-config.js';
import { inspectRazorpayConfiguration } from '../payments/razorpay-config.js';

export type HealthStatusLevel = 'Healthy' | 'Degraded' | 'Unavailable' | 'Unverified' | 'Not Configured';

export interface IntegrationHealthItem {
  key: 'otp' | 'razorpay' | 'mux' | 'firebase' | 'zoom';
  name: string;
  status: HealthStatusLevel;
  verificationState: 'Verified' | 'Unverified' | 'Degraded' | 'Unavailable' | 'Not Configured';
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
    const smsProvider = this.valueOf('SMS_PROVIDER').toLowerCase();
    const sendUrl = this.valueOf('MYPROFUNNELS_OTP_API_URL').replace(/\/+$/, '');
    const verifyUrl = this.valueOf('MYPROFUNNELS_OTP_VERIFY_URL').replace(/\/+$/, '');
    const otpKeysPresent =
      this.hasNonEmpty('MYPROFUNNELS_SMS_API_KEY') &&
      this.hasNonEmpty('MYPROFUNNELS_OTP_ID') &&
      sendUrl === 'https://sms-otp.myprofunnels.co.in/dev/otp/send' &&
      verifyUrl === 'https://sms-otp.myprofunnels.co.in/dev/otp/verify';
    const otpAnyPresent =
      this.hasNonEmpty('MYPROFUNNELS_SMS_API_KEY') ||
      this.hasNonEmpty('MYPROFUNNELS_OTP_ID') ||
      this.hasNonEmpty('MYPROFUNNELS_OTP_API_URL') ||
      this.hasNonEmpty('MYPROFUNNELS_OTP_VERIFY_URL');
    const otpStatus: HealthStatusLevel =
      smsProvider === 'myprofunnels' && otpKeysPresent
        ? 'Healthy'
        : otpAnyPresent
          ? 'Degraded'
          : 'Not Configured';

    // 2. Razorpay Payments
    const razorpayInspection = inspectRazorpayConfiguration(this.config);

    // 3. Video Streaming Service (Mux backend)
    const muxInspection = inspectMuxConfiguration(this.config);

    // 4. Push Notifications (Firebase Admin)
    const firebaseInspection = inspectFirebaseConfiguration(this.config);

    // 5. Live Video Classes (Zoom)
    const zoomInspection = inspectZoomConfiguration(this.config);

    const verificationFromStatus = (status: HealthStatusLevel): IntegrationHealthItem['verificationState'] =>
      status === 'Healthy' ? 'Unverified' : status;

    return [
      {
        key: 'otp',
        name: 'SMS Verification (OTP)',
        status: otpStatus,
        verificationState: verificationFromStatus(otpStatus),
        configured: otpStatus === 'Healthy',
        summary:
          otpStatus === 'Healthy'
            ? 'SMS verification credentials configured (live delivery unverified until OTP request).'
            : otpStatus === 'Degraded'
              ? 'SMS verification configuration is incomplete or mismatched.'
              : 'SMS verification is not configured yet.',
      },
      {
        key: 'razorpay',
        name: 'Razorpay Payments',
        status: razorpayInspection.status,
        verificationState: verificationFromStatus(razorpayInspection.status),
        configured: razorpayInspection.liveExecutionAllowed,
        summary: razorpayInspection.summary,
      },
      {
        key: 'mux',
        name: 'Video Streaming Service',
        status: muxInspection.status,
        verificationState: verificationFromStatus(muxInspection.status),
        configured: muxInspection.status === 'Healthy',
        summary: muxInspection.summary,
      },
      {
        key: 'firebase',
        name: 'Push Notifications',
        status: firebaseInspection.status,
        verificationState: verificationFromStatus(firebaseInspection.status),
        configured: firebaseInspection.status === 'Healthy',
        summary: firebaseInspection.summary,
      },
      {
        key: 'zoom',
        name: 'Live Video Classes (Zoom)',
        status: zoomInspection.status,
        verificationState: verificationFromStatus(zoomInspection.status),
        configured: zoomInspection.status === 'Healthy',
        summary: zoomInspection.summary,
      },
    ];
  }
}
