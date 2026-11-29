import { createPrivateKey } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { ConfigService } from '@nestjs/config';

export type FirebaseCredentialSource =
  | 'google_application_credentials'
  | 'service_account_env'
  | 'none';

export interface FirebaseConfigValues {
  enabled: boolean;
  googleApplicationCredentials: string;
  projectId: string;
  clientEmail: string;
  privateKeyRaw: string;
}

export interface FirebaseConfigInspection {
  enabled: boolean;
  credentialSource: FirebaseCredentialSource;
  credentialsFileConfigured: boolean;
  credentialsFileExists: boolean;
  projectIdConfigured: boolean;
  clientEmailConfigured: boolean;
  privateKeyConfigured: boolean;
  privateKeyValid: boolean;
  status: 'Healthy' | 'Degraded' | 'Not Configured';
  issues: string[];
  summary: string;
}

function readKey(config: ConfigService, key: string): string {
  return (config.get<string>(key) ?? process.env[key] ?? '').trim();
}

export function readFirebaseConfig(config: ConfigService): FirebaseConfigValues {
  return {
    enabled: readKey(config, 'FIREBASE_ENABLED') === 'true',
    googleApplicationCredentials: readKey(config, 'GOOGLE_APPLICATION_CREDENTIALS'),
    projectId: readKey(config, 'FIREBASE_PROJECT_ID'),
    clientEmail: readKey(config, 'FIREBASE_CLIENT_EMAIL'),
    privateKeyRaw: readKey(config, 'FIREBASE_PRIVATE_KEY'),
  };
}

/**
 * Normalizes a Firebase service account private key from PEM (with literal or escaped \n)
 * or base64-encoded PEM/DER without ever logging or returning key bytes.
 */
export function normalizeFirebasePrivateKey(raw: string): string {
  const trimmed = raw.trim().replace(/^["']|["']$/g, '');
  if (!trimmed) {
    throw new Error('Firebase private key is empty');
  }

  let pemCandidate = trimmed.replace(/\\n/g, '\n');
  if (!pemCandidate.includes('-----BEGIN ')) {
    const decoded = Buffer.from(trimmed, 'base64').toString('utf8').trim();
    if (decoded.includes('-----BEGIN ')) {
      pemCandidate = decoded.replace(/\\n/g, '\n');
    }
  }

  const keyObj = createPrivateKey(pemCandidate);
  if (keyObj.asymmetricKeyType !== 'rsa') {
    throw new Error('Firebase service account private key must be an RSA private key');
  }
  return keyObj.export({ format: 'pem', type: 'pkcs8' }).toString();
}

export function inspectFirebaseConfiguration(config: ConfigService): FirebaseConfigInspection {
  const values = readFirebaseConfig(config);
  const credentialsFileConfigured = Boolean(values.googleApplicationCredentials);
  const credentialsFileExists = credentialsFileConfigured
    ? existsSync(values.googleApplicationCredentials)
    : false;

  const projectIdConfigured = Boolean(values.projectId);
  const clientEmailConfigured = Boolean(
    values.clientEmail && values.clientEmail.includes('@'),
  );
  const privateKeyConfigured = Boolean(values.privateKeyRaw);

  let privateKeyValid = false;
  const issues: string[] = [];

  if (privateKeyConfigured) {
    try {
      normalizeFirebasePrivateKey(values.privateKeyRaw);
      privateKeyValid = true;
    } catch {
      issues.push('FIREBASE_PRIVATE_KEY is not a valid RSA PEM private key.');
    }
  }

  const envCredentialsComplete =
    projectIdConfigured && clientEmailConfigured && privateKeyConfigured && privateKeyValid;

  const anyPresent =
    values.enabled ||
    credentialsFileConfigured ||
    projectIdConfigured ||
    Boolean(values.clientEmail) ||
    privateKeyConfigured;

  if (!anyPresent) {
    return {
      enabled: false,
      credentialSource: 'none',
      credentialsFileConfigured: false,
      credentialsFileExists: false,
      projectIdConfigured: false,
      clientEmailConfigured: false,
      privateKeyConfigured: false,
      privateKeyValid: false,
      status: 'Not Configured',
      issues: ['Firebase credentials are not configured.'],
      summary: 'Firebase push notifications not configured yet.',
    };
  }

  let credentialSource: FirebaseCredentialSource = 'none';
  if (envCredentialsComplete) {
    credentialSource = 'service_account_env';
  } else if (credentialsFileConfigured && credentialsFileExists) {
    credentialSource = 'google_application_credentials';
  } else if (credentialsFileConfigured && !credentialsFileExists) {
    issues.push('GOOGLE_APPLICATION_CREDENTIALS points to a file that does not exist.');
  }

  if (credentialSource === 'none') {
    if (projectIdConfigured || Boolean(values.clientEmail) || privateKeyConfigured) {
      if (!projectIdConfigured) issues.push('FIREBASE_PROJECT_ID is missing.');
      if (!clientEmailConfigured) issues.push('FIREBASE_CLIENT_EMAIL is missing or invalid.');
      if (!privateKeyConfigured) issues.push('FIREBASE_PRIVATE_KEY is missing.');
    } else if (!credentialsFileConfigured) {
      issues.push(
        'Configure GOOGLE_APPLICATION_CREDENTIALS or FIREBASE_PROJECT_ID/FIREBASE_CLIENT_EMAIL/FIREBASE_PRIVATE_KEY.',
      );
    }
  }

  if (!values.enabled) {
    issues.push('FIREBASE_ENABLED is false; push notification delivery remains disabled.');
  }

  const fullyReady = values.enabled && credentialSource !== 'none' && issues.length === 0;

  return {
    enabled: values.enabled,
    credentialSource,
    credentialsFileConfigured,
    credentialsFileExists,
    projectIdConfigured,
    clientEmailConfigured,
    privateKeyConfigured,
    privateKeyValid,
    status: fullyReady ? 'Healthy' : 'Degraded',
    issues,
    summary: fullyReady
      ? `Firebase Admin messaging configured (${credentialSource === 'google_application_credentials' ? 'local credentials file' : 'environment service account'}).`
      : issues[0] ?? 'Firebase configuration incomplete.',
  };
}
