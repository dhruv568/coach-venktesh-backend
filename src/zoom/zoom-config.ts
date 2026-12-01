import type { ConfigService } from '@nestjs/config';

export interface ZoomConfigValues {
  enabled: boolean;
  accountId: string;
  clientId: string;
  clientSecret: string;
  hostUserId: string;
  webhookSecret: string;
  meetingSdkKey: string;
  meetingSdkSecret: string;
}

export interface ZoomConfigInspection {
  enabled: boolean;
  oauthCredentialsConfigured: boolean;
  hostUserConfigured: boolean;
  webhookSecretConfigured: boolean;
  meetingSdkConfigured: boolean;
  status: 'Healthy' | 'Degraded' | 'Not Configured';
  issues: string[];
  summary: string;
  meetingSdkSummary: string;
}

function readKey(config: ConfigService, key: string): string {
  return (config.get<string>(key) ?? process.env[key] ?? '').trim();
}

export function readZoomConfig(config: ConfigService): ZoomConfigValues {
  return {
    enabled: readKey(config, 'ZOOM_ENABLED') === 'true',
    accountId: readKey(config, 'ZOOM_ACCOUNT_ID'),
    clientId: readKey(config, 'ZOOM_CLIENT_ID'),
    clientSecret: readKey(config, 'ZOOM_CLIENT_SECRET'),
    hostUserId: readKey(config, 'ZOOM_HOST_USER_ID'),
    webhookSecret:
      readKey(config, 'ZOOM_WEBHOOK_SECRET') || readKey(config, 'ZOOM_WEBHOOK_SECRET_TOKEN'),
    meetingSdkKey: readKey(config, 'ZOOM_MEETING_SDK_KEY') || readKey(config, 'ZOOM_SDK_KEY'),
    meetingSdkSecret:
      readKey(config, 'ZOOM_MEETING_SDK_SECRET') || readKey(config, 'ZOOM_SDK_SECRET'),
  };
}

export function inspectZoomConfiguration(config: ConfigService): ZoomConfigInspection {
  const values = readZoomConfig(config);
  const oauthCredentialsConfigured = Boolean(
    values.accountId && values.clientId && values.clientSecret,
  );
  const hostUserConfigured = Boolean(values.hostUserId);
  const webhookSecretConfigured = Boolean(values.webhookSecret);
  const meetingSdkConfigured = Boolean(values.meetingSdkKey && values.meetingSdkSecret);
  const meetingSdkSummary = meetingSdkConfigured
    ? 'Zoom Meeting SDK signing credentials are configured for embedded in-app sessions.'
    : 'In-app Meeting SDK credentials (ZOOM_MEETING_SDK_KEY / ZOOM_MEETING_SDK_SECRET) are not configured yet.';

  const anyPresent =
    values.enabled ||
    Boolean(
      values.accountId ||
      values.clientId ||
      values.clientSecret ||
      values.hostUserId ||
      values.webhookSecret ||
      values.meetingSdkKey ||
      values.meetingSdkSecret,
    );

  if (!anyPresent) {
    return {
      enabled: false,
      oauthCredentialsConfigured: false,
      hostUserConfigured: false,
      webhookSecretConfigured: false,
      meetingSdkConfigured: false,
      status: 'Not Configured',
      issues: ['Zoom credentials are not configured.'],
      summary: 'Zoom integration not configured yet.',
      meetingSdkSummary,
    };
  }

  const issues: string[] = [];
  if (!oauthCredentialsConfigured) {
    issues.push('ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, or ZOOM_CLIENT_SECRET is missing.');
  }
  if (!hostUserConfigured) {
    issues.push('ZOOM_HOST_USER_ID is not configured.');
  }
  if (!webhookSecretConfigured) {
    issues.push('ZOOM_WEBHOOK_SECRET is not configured.');
  }
  if (!values.enabled) {
    issues.push('ZOOM_ENABLED is false; automated Zoom meetings remain disabled.');
  }

  const fullyReady =
    values.enabled &&
    oauthCredentialsConfigured &&
    hostUserConfigured &&
    webhookSecretConfigured;

  return {
    enabled: values.enabled,
    oauthCredentialsConfigured,
    hostUserConfigured,
    webhookSecretConfigured,
    meetingSdkConfigured,
    status: fullyReady ? 'Healthy' : 'Degraded',
    issues,
    summary: fullyReady
      ? 'Zoom Server-to-Server OAuth, host user, and webhook verification are configured and active.'
      : issues[0] ?? 'Zoom configuration incomplete.',
    meetingSdkSummary,
  };
}
