import type { ConfigService } from '@nestjs/config';
import { inspectRazorpayConfiguration, type RazorpayConfigInspection } from './razorpay-config.js';

export type DistributionChannel = 'direct_apk' | 'google_play' | 'app_store';
export type BackendDistributionMode = DistributionChannel | 'multi';

export interface DistributionConfigInspection {
  channel: BackendDistributionMode;
  valid: boolean;
  directApkAllowed: boolean;
  storeBillingChannelAllowed: boolean;
  storeBillingEnabled: boolean;
  razorpay: RazorpayConfigInspection;
  razorpayDigitalCheckoutAllowed: boolean;
  allowedRazorpayPurposes: Array<'BOOKING' | 'COURSE' | 'LIVE_SESSION'>;
  issues: string[];
  summary: string;
}

type ConfigSource = ConfigService | NodeJS.ProcessEnv;

function isConfigService(source: ConfigSource): source is ConfigService {
  return typeof (source as ConfigService).get === 'function';
}

function readValue(source: ConfigSource, key: string): string {
  if (isConfigService(source)) {
    const val = source.get<string>(key) ?? process.env[key];
    return typeof val === 'string' ? val.trim() : '';
  }
  const val = source[key];
  return typeof val === 'string' ? val.trim() : '';
}

export function normalizeDistributionChannel(raw: string): string {
  const normalized = raw.trim().toLowerCase().replace(/-/g, '_');
  if (!normalized) return 'direct_apk';
  if (normalized === 'direct' || normalized === 'apk') return 'direct_apk';
  if (normalized === 'apple' || normalized === 'ios') return 'app_store';
  if (normalized === 'android_play') return 'google_play';
  return normalized;
}

export function isSupportedBackendDistributionMode(value: string): value is BackendDistributionMode {
  return ['direct_apk', 'google_play', 'app_store', 'multi'].includes(value);
}

export function isSupportedClientDistributionChannel(value: string): value is DistributionChannel {
  return ['direct_apk', 'google_play', 'app_store'].includes(value);
}

export function inspectDistributionConfiguration(source: ConfigSource): DistributionConfigInspection {
  const rawChannel = readValue(source, 'DISTRIBUTION_CHANNEL');
  const normalized = normalizeDistributionChannel(rawChannel);
  const valid = isSupportedBackendDistributionMode(normalized);
  const channel: BackendDistributionMode = valid ? normalized : 'direct_apk';

  const directApkAllowed = valid && (channel === 'direct_apk' || channel === 'multi');
  const storeBillingChannelAllowed =
    valid && (channel === 'google_play' || channel === 'app_store' || channel === 'multi');

  const storeBillingEnabled = readValue(source, 'STORE_BILLING_ENABLED') === 'true';
  const razorpay = inspectRazorpayConfiguration(source);
  const razorpayDigitalCheckoutAllowed = directApkAllowed && razorpay.liveExecutionAllowed;

  const issues: string[] = [];
  if (!valid) {
    issues.push('DISTRIBUTION_CHANNEL must be one of direct_apk, google_play, app_store, or multi.');
  }
  if (!directApkAllowed) {
    issues.push(`Razorpay digital product checkout is restricted under DISTRIBUTION_CHANNEL=${channel}.`);
  }

  let summary = '';
  if (!valid) {
    summary = 'Invalid distribution-channel configuration.';
  } else if (directApkAllowed) {
    summary = razorpayDigitalCheckoutAllowed
      ? `Direct APK distribution active (${channel}): Razorpay enabled for consultations, courses, and live classes; store billing disabled.`
      : `Direct APK distribution active (${channel}): store billing disabled; Razorpay digital checkout awaits PAYMENTS_ENABLED activation.`;
  } else {
    summary = `Store distribution (${channel}) active: Razorpay restricted to consultations; digital products require store billing.`;
  }

  return {
    channel,
    valid,
    directApkAllowed,
    storeBillingChannelAllowed,
    storeBillingEnabled,
    razorpay,
    razorpayDigitalCheckoutAllowed,
    allowedRazorpayPurposes: directApkAllowed ? ['BOOKING', 'COURSE', 'LIVE_SESSION'] : ['BOOKING'],
    issues,
    summary,
  };
}
