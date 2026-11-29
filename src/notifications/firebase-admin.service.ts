import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  applicationDefault,
  cert,
  getApp,
  getApps,
  initializeApp,
  type App,
} from 'firebase-admin/app';
import {
  getMessaging,
  type BatchResponse,
  type Message,
  type Messaging,
} from 'firebase-admin/messaging';
import {
  inspectFirebaseConfiguration,
  normalizeFirebasePrivateKey,
  readFirebaseConfig,
  type FirebaseConfigInspection,
} from './firebase-config.js';

export const FIREBASE_MESSAGING_TRANSPORT = Symbol('FIREBASE_MESSAGING_TRANSPORT');
export const FIREBASE_APP_NAME = 'coach-venktesh-fcm';

export interface FirebaseSendMessage {
  token: string;
  notification?: {
    title: string;
    body: string;
  };
  data: Record<string, string>;
  android?: Message['android'];
  apns?: Message['apns'];
}

export interface FirebaseSendItemResult {
  success: boolean;
  messageId?: string;
  errorCode?: string;
  errorMessage?: string;
}

export interface FirebaseSendBatchResult {
  successCount: number;
  failureCount: number;
  responses: FirebaseSendItemResult[];
}

export interface FirebaseMessagingTransport {
  sendEach(messages: FirebaseSendMessage[]): Promise<FirebaseSendBatchResult>;
}

export interface FirebaseHealthDiagnostics extends FirebaseConfigInspection {
  initialized: boolean;
  appName: string;
  lastErrorSanitized: string | null;
}

const TRANSIENT_ERROR_CODES = new Set([
  'messaging/internal-error',
  'messaging/server-unavailable',
  'messaging/quota-exceeded',
  'messaging/message-rate-exceeded',
  'messaging/device-message-rate-exceeded',
  'messaging/unknown-error',
  'app/network-error',
  'app/network-timeout',
]);

const INVALID_TOKEN_ERROR_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
  'messaging/mismatched-credential',
]);

export function classifyFirebaseError(code?: string): 'INVALID_TOKEN' | 'TEMPORARY' | 'PERMANENT' {
  if (!code) return 'TEMPORARY';
  if (INVALID_TOKEN_ERROR_CODES.has(code)) return 'INVALID_TOKEN';
  if (TRANSIENT_ERROR_CODES.has(code)) return 'TEMPORARY';
  return 'PERMANENT';
}

function sanitizeFirebaseError(err: unknown): { code: string; message: string } {
  const rawCode =
    typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string'
      ? err.code
      : 'messaging/internal-error';
  const code = /^(messaging|app)\/[a-z-]{1,64}$/.test(rawCode)
    ? rawCode
    : 'messaging/internal-error';
  return { code, message: 'Firebase provider request failed.' };
}

@Injectable()
export class FirebaseAdminService {
  private readonly logger = new Logger(FirebaseAdminService.name);
  private appInstance: App | null = null;
  private messagingInstance: Messaging | null = null;
  private initPromise: Promise<boolean> | null = null;
  private lastErrorSanitized: string | null = null;

  constructor(
    private readonly config: ConfigService,
    @Optional()
    @Inject(FIREBASE_MESSAGING_TRANSPORT)
    private readonly injectedTransport?: FirebaseMessagingTransport,
  ) {}

  getConfigInspection(): FirebaseConfigInspection {
    return inspectFirebaseConfiguration(this.config);
  }

  isEnabled(): boolean {
    return readFirebaseConfig(this.config).enabled;
  }

  isConfiguredAndEnabled(): boolean {
    const inspection = this.getConfigInspection();
    if (!inspection.enabled) return false;
    if (this.injectedTransport) return true;
    return inspection.credentialSource !== 'none' && inspection.status === 'Healthy';
  }

  /**
   * Initializes the Firebase Admin SDK once (single-flight).
   * Returns false gracefully when disabled, misconfigured, or initialization fails.
   */
  async ensureInitialized(): Promise<boolean> {
    if (this.injectedTransport) {
      return this.isEnabled();
    }

    const inspection = this.getConfigInspection();
    if (!inspection.enabled || inspection.credentialSource === 'none') {
      return false;
    }

    if (this.messagingInstance) {
      return true;
    }

    if (this.initPromise) {
      return this.initPromise;
    }

    this.initPromise = this.initializeOnce();
    try {
      return await this.initPromise;
    } finally {
      this.initPromise = null;
    }
  }

  private async initializeOnce(): Promise<boolean> {
    try {
      const existing = getApps().find((a) => a.name === FIREBASE_APP_NAME);
      if (existing) {
        this.appInstance = existing;
        this.messagingInstance = getMessaging(existing);
        this.lastErrorSanitized = null;
        return true;
      }

      const cfg = readFirebaseConfig(this.config);
      const inspection = inspectFirebaseConfiguration(this.config);

      let credential;
      const projectId: string | undefined = cfg.projectId || undefined;

      if (inspection.credentialSource === 'service_account_env') {
        const privateKey = normalizeFirebasePrivateKey(cfg.privateKeyRaw);
        credential = cert({
          projectId: cfg.projectId,
          clientEmail: cfg.clientEmail,
          privateKey,
        });
      } else if (inspection.credentialSource === 'google_application_credentials') {
        credential = cfg.googleApplicationCredentials
          ? cert(cfg.googleApplicationCredentials)
          : applicationDefault();
      } else {
        this.lastErrorSanitized = 'Firebase credentials are incomplete or missing.';
        return false;
      }

      let app: App;
      try {
        app = getApp(FIREBASE_APP_NAME);
      } catch {
        app = initializeApp(
          {
            credential,
            ...(projectId ? { projectId } : {}),
          },
          FIREBASE_APP_NAME,
        );
      }

      this.appInstance = app;
      this.messagingInstance = getMessaging(app);
      this.lastErrorSanitized = null;
      this.logger.log(
        JSON.stringify({
          event: 'firebase_admin_initialized',
          credentialSource: inspection.credentialSource,
        }),
      );
      return true;
    } catch (error) {
      const safe = sanitizeFirebaseError(error);
      this.lastErrorSanitized = safe.message;
      this.logger.warn(
        JSON.stringify({
          event: 'firebase_admin_init_failed',
          code: safe.code,
          reason: safe.message,
        }),
      );
      return false;
    }
  }

  getHealthDiagnostics(): FirebaseHealthDiagnostics {
    const inspection = this.getConfigInspection();
    const initialized = this.injectedTransport
      ? inspection.enabled
      : Boolean(this.messagingInstance || getApps().some((a) => a.name === FIREBASE_APP_NAME));

    return {
      ...inspection,
      initialized,
      appName: FIREBASE_APP_NAME,
      lastErrorSanitized: this.lastErrorSanitized,
    };
  }

  async sendBatch(messages: FirebaseSendMessage[]): Promise<FirebaseSendBatchResult> {
    if (messages.length === 0) {
      return { successCount: 0, failureCount: 0, responses: [] };
    }

    const ready = await this.ensureInitialized();
    if (!ready) {
      return {
        successCount: 0,
        failureCount: messages.length,
        responses: messages.map(() => ({
          success: false,
          errorCode: this.isEnabled() ? 'firebase/not-configured' : 'firebase/disabled',
          errorMessage: this.isEnabled()
            ? 'Firebase service account is not configured or failed initialization.'
            : 'FIREBASE_ENABLED is false.',
        })),
      };
    }

    if (this.injectedTransport) {
      return this.injectedTransport.sendEach(messages);
    }

    if (!this.messagingInstance) {
      return {
        successCount: 0,
        failureCount: messages.length,
        responses: messages.map(() => ({
          success: false,
          errorCode: 'firebase/not-initialized',
          errorMessage: 'Firebase Messaging client is not initialized.',
        })),
      };
    }

    try {
      const fcmMessages: Message[] = messages.map((m) => ({
        token: m.token,
        ...(m.notification ? { notification: m.notification } : {}),
        data: m.data,
        ...(m.android ? { android: m.android } : {}),
        ...(m.apns ? { apns: m.apns } : {}),
      }));
      const batch: BatchResponse = await this.messagingInstance.sendEach(fcmMessages);
      return {
        successCount: batch.successCount,
        failureCount: batch.failureCount,
        responses: batch.responses.map((res) => {
          if (res.success) {
            return { success: true, messageId: res.messageId };
          }
          const safe = sanitizeFirebaseError(res.error);
          return {
            success: false,
            errorCode: safe.code,
            errorMessage: safe.message,
          };
        }),
      };
    } catch (error) {
      const safe = sanitizeFirebaseError(error);
      this.lastErrorSanitized = safe.message;
      return {
        successCount: 0,
        failureCount: messages.length,
        responses: messages.map(() => ({
          success: false,
          errorCode: safe.code,
          errorMessage: safe.message,
        })),
      };
    }
  }
}
