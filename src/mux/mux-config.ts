import { createPrivateKey } from 'node:crypto';
import type { ConfigService } from '@nestjs/config';

export interface MuxConfigValues {
  enabled: boolean;
  tokenId: string;
  tokenSecret: string;
  environmentId: string;
  signingKeyId: string;
  signingPrivateKeyRaw: string;
  webhookSecret: string;
}

export interface MuxConfigInspection {
  enabled: boolean;
  credentialsConfigured: boolean;
  environmentIdConfigured: boolean;
  signingKeyConfigured: boolean;
  signingKeyValid: boolean;
  webhookSecretConfigured: boolean;
  status: 'Healthy' | 'Degraded' | 'Not Configured';
  issues: string[];
  summary: string;
}

function readKey(config: ConfigService, key: string): string {
  return (config.get<string>(key) ?? process.env[key] ?? '').trim();
}

export function readMuxConfig(config: ConfigService): MuxConfigValues {
  return {
    enabled: readKey(config, 'MUX_ENABLED') === 'true',
    tokenId: readKey(config, 'MUX_TOKEN_ID'),
    tokenSecret: readKey(config, 'MUX_TOKEN_SECRET'),
    environmentId: readKey(config, 'MUX_ENVIRONMENT_ID'),
    signingKeyId: readKey(config, 'MUX_SIGNING_KEY_ID'),
    signingPrivateKeyRaw: readKey(config, 'MUX_SIGNING_PRIVATE_KEY'),
    webhookSecret: readKey(config, 'MUX_WEBHOOK_SECRET'),
  };
}

/**
 * Supports PEM (including escaped \n in single-line env files) and Base64-encoded PEM/DER.
 * Validates RSA private key integrity via Node crypto without revealing key bytes.
 */
export function normalizeMuxPrivateKey(raw: string): string {
  const trimmed = raw.trim().replace(/^["']|["']$/g, '');
  if (!trimmed) {
    throw new Error('Mux signing private key is empty');
  }

  let pemCandidate = trimmed.replace(/\\n/g, '\n');
  if (!pemCandidate.includes('-----BEGIN ')) {
    const decoded = Buffer.from(trimmed, 'base64').toString('utf8').trim();
    if (decoded.includes('-----BEGIN ')) {
      pemCandidate = decoded.replace(/\\n/g, '\n');
    } else {
      const derBuf = Buffer.from(trimmed, 'base64');
      try {
        const keyObj = createPrivateKey({ key: derBuf, format: 'der', type: 'pkcs8' });
        if (keyObj.asymmetricKeyType !== 'rsa') {
          throw new Error('Mux signing key must be RSA');
        }
        return keyObj.export({ format: 'pem', type: 'pkcs8' }).toString();
      } catch {
        const keyObj = createPrivateKey({ key: derBuf, format: 'der', type: 'pkcs1' });
        if (keyObj.asymmetricKeyType !== 'rsa') {
          throw new Error('Mux signing key must be RSA');
        }
        return keyObj.export({ format: 'pem', type: 'pkcs8' }).toString();
      }
    }
  }

  const keyObj = createPrivateKey(pemCandidate);
  if (keyObj.asymmetricKeyType !== 'rsa') {
    throw new Error('Mux signing key must be an RSA private key');
  }
  return keyObj.export({ format: 'pem', type: 'pkcs8' }).toString();
}

export function inspectMuxConfiguration(config: ConfigService): MuxConfigInspection {
  const values = readMuxConfig(config);
  const credentialsConfigured = Boolean(values.tokenId && values.tokenSecret);
  const environmentIdConfigured = Boolean(values.environmentId);
  const signingKeyConfigured = Boolean(values.signingKeyId && values.signingPrivateKeyRaw);
  const webhookSecretConfigured = Boolean(values.webhookSecret);

  let signingKeyValid = false;
  const issues: string[] = [];

  if (values.signingPrivateKeyRaw) {
    try {
      normalizeMuxPrivateKey(values.signingPrivateKeyRaw);
      signingKeyValid = Boolean(values.signingKeyId);
      if (!values.signingKeyId) {
        issues.push('MUX_SIGNING_KEY_ID is missing.');
      }
    } catch {
      issues.push('MUX_SIGNING_PRIVATE_KEY is not a valid RSA private key.');
    }
  }

  const anyPresent =
    values.enabled ||
    Boolean(
      values.tokenId ||
      values.tokenSecret ||
      values.environmentId ||
      values.signingKeyId ||
      values.signingPrivateKeyRaw ||
      values.webhookSecret,
    );

  if (!anyPresent) {
    return {
      enabled: false,
      credentialsConfigured: false,
      environmentIdConfigured: false,
      signingKeyConfigured: false,
      signingKeyValid: false,
      webhookSecretConfigured: false,
      status: 'Not Configured',
      issues: ['Video streaming credentials are not configured.'],
      summary: 'Video streaming is not configured yet.',
    };
  }

  if (!credentialsConfigured) issues.push('MUX_TOKEN_ID or MUX_TOKEN_SECRET is missing.');
  if (!signingKeyConfigured) issues.push('MUX_SIGNING_KEY_ID or MUX_SIGNING_PRIVATE_KEY is missing.');
  if (!webhookSecretConfigured) issues.push('MUX_WEBHOOK_SECRET is not configured.');
  if (!values.enabled) issues.push('MUX_ENABLED is false; streaming and uploads remain disabled until owner approval.');

  const fullyReady =
    values.enabled &&
    credentialsConfigured &&
    signingKeyConfigured &&
    signingKeyValid &&
    webhookSecretConfigured;

  const status: MuxConfigInspection['status'] = fullyReady ? 'Healthy' : 'Degraded';

  const sanitizedSummary = fullyReady
    ? 'Video streaming service and signed playback are active.'
    : !credentialsConfigured || !signingKeyConfigured || !signingKeyValid || !webhookSecretConfigured
      ? 'Video streaming service configuration is incomplete.'
      : 'Video streaming service is currently disabled.';

  return {
    enabled: values.enabled,
    credentialsConfigured,
    environmentIdConfigured,
    signingKeyConfigured,
    signingKeyValid,
    webhookSecretConfigured,
    status,
    issues,
    summary: sanitizedSummary,
  };
}
