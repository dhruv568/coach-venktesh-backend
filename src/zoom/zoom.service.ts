import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
  UnauthorizedException,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../database/prisma.service.js';
import { AuditService } from '../admin/audit.service.js';
import { NotificationHooksService } from '../notifications/notification-hooks.service.js';
import { inspectZoomConfiguration, readZoomConfig, type ZoomConfigValues } from './zoom-config.js';

export const ZOOM_HTTP_TRANSPORT = Symbol('ZOOM_HTTP_TRANSPORT');
export const ZOOM_CLOCK = Symbol('ZOOM_CLOCK');
export const ZOOM_REQUEST_TIMEOUT_MS = Symbol('ZOOM_REQUEST_TIMEOUT_MS');
export const ZOOM_WEBHOOK_ACK_DEADLINE_MS = Symbol('ZOOM_WEBHOOK_ACK_DEADLINE_MS');

export type ZoomHttpTransport = (url: string, init: RequestInit) => Promise<Response>;

export interface ZoomMeetingRecord {
  id: string;
  uuid?: string;
  hostId?: string;
  topic: string;
  startTime: string;
  duration: number;
  timezone: string;
  status?: string;
  joinUrl: string;
  startUrl?: string;
  password?: string;
}

export interface CreateZoomMeetingInput {
  topic: string;
  startAt: Date;
  durationMinutes: number;
  timezone?: string;
  agenda?: string;
  waitingRoom?: boolean;
}

export interface UpdateZoomMeetingInput {
  topic?: string;
  startAt?: Date;
  durationMinutes?: number;
  timezone?: string;
  agenda?: string;
}

interface CachedToken {
  cacheKey: string;
  accessToken: string;
  expiresAtMs: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_WEBHOOK_ACK_DEADLINE_MS = 1_500;
const WEBHOOK_WORKER_INTERVAL_MS = 15_000;
const WEBHOOK_STALE_LOCK_MS = 120_000;
const WEBHOOK_MAX_ATTEMPTS = 5;
const TOKEN_REFRESH_BUFFER_MS = 60_000;
const WEBHOOK_REPLAY_WINDOW_SECONDS = 300;
const MAX_RETRY_AFTER_MS = 1_500;

@Injectable()
export class ZoomService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ZoomService.name);
  private readonly transport: ZoomHttpTransport;
  private readonly nowMs: () => number;
  private readonly timeoutMs: number;
  private readonly webhookAckDeadlineMs: number;
  private readonly workerId = `zoom-wh-${randomUUID().slice(0, 8)}`;
  private workerTimer: ReturnType<typeof setInterval> | null = null;
  private startupRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private webhookTickRunning = false;
  private cachedToken: CachedToken | null = null;
  private inFlightToken: { cacheKey: string; promise: Promise<string> } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationHooksService,
    @Optional() @Inject(ZOOM_HTTP_TRANSPORT) transport?: ZoomHttpTransport,
    @Optional() @Inject(ZOOM_CLOCK) clock?: () => number,
    @Optional() @Inject(ZOOM_REQUEST_TIMEOUT_MS) timeoutMs?: number,
    @Optional() @Inject(ZOOM_WEBHOOK_ACK_DEADLINE_MS) webhookAckDeadlineMs?: number,
  ) {
    this.transport = transport ?? ((url, init) => fetch(url, init));
    this.nowMs = clock ?? (() => Date.now());
    this.timeoutMs = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
    this.webhookAckDeadlineMs =
      typeof webhookAckDeadlineMs === 'number' && webhookAckDeadlineMs > 0
        ? webhookAckDeadlineMs
        : DEFAULT_WEBHOOK_ACK_DEADLINE_MS;
  }

  onModuleInit(): void {
    if (process.env['NODE_ENV'] !== 'test') {
      this.startWebhookWorker();
      this.startupRecoveryTimer = setTimeout(() => {
        void this.runWebhookWorkerTick();
      }, 1_000);
      this.startupRecoveryTimer.unref?.();
    }
  }

  onModuleDestroy(): void {
    this.stopWebhookWorker();
  }

  startWebhookWorker(intervalMs = WEBHOOK_WORKER_INTERVAL_MS): void {
    if (this.workerTimer) return;
    this.workerTimer = setInterval(() => {
      void this.runWebhookWorkerTick();
    }, intervalMs);
    this.workerTimer.unref?.();
  }

  stopWebhookWorker(): void {
    if (this.startupRecoveryTimer) {
      clearTimeout(this.startupRecoveryTimer);
      this.startupRecoveryTimer = null;
    }
    if (this.workerTimer) {
      clearInterval(this.workerTimer);
      this.workerTimer = null;
    }
  }

  getConfigInspection() {
    return inspectZoomConfiguration(this.config);
  }

  isEnabled(): boolean {
    return readZoomConfig(this.config).enabled;
  }

  clearTokenCache(): void {
    this.cachedToken = null;
    this.inFlightToken = null;
  }

  private requireActiveConfig(options: { requireHostUser?: boolean } = {}): ZoomConfigValues {
    const cfg = readZoomConfig(this.config);
    if (!cfg.enabled) {
      throw new ServiceUnavailableException('Zoom integration is disabled (ZOOM_ENABLED=false)');
    }
    if (!cfg.accountId || !cfg.clientId || !cfg.clientSecret) {
      throw new ServiceUnavailableException('Zoom Server-to-Server OAuth credentials are not configured');
    }
    if (options.requireHostUser && !cfg.hostUserId) {
      throw new ServiceUnavailableException('ZOOM_HOST_USER_ID is not configured');
    }
    return cfg;
  }

  private async sleep(ms: number): Promise<void> {
    if (ms <= 0) return;
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Zoom API request timed out')), this.timeoutMs);
    try {
      return await this.transport(url, { ...init, signal: controller.signal });
    } catch (error) {
      const isAbort =
        (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) ||
        controller.signal.aborted;
      throw new ServiceUnavailableException(
        isAbort ? 'Zoom API request timed out' : 'Zoom API network request failed',
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async getAccessToken(forceRefresh = false): Promise<string> {
    const cfg = this.requireActiveConfig();
    const cacheKey = `${cfg.accountId}:${cfg.clientId}`;
    const now = this.nowMs();

    if (!forceRefresh && this.cachedToken && this.cachedToken.cacheKey === cacheKey) {
      if (now < this.cachedToken.expiresAtMs) {
        return this.cachedToken.accessToken;
      }
    }

    if (!forceRefresh && this.inFlightToken && this.inFlightToken.cacheKey === cacheKey) {
      return this.inFlightToken.promise;
    }

    const tokenPromise = (async () => {
      const basic = Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`, 'utf8').toString('base64');
      const body = new URLSearchParams({
        grant_type: 'account_credentials',
        account_id: cfg.accountId,
      });

      const response = await this.fetchWithTimeout('https://zoom.us/oauth/token', {
        method: 'POST',
        headers: {
          Authorization: `Basic ${basic}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: body.toString(),
      });

      let parsed: Record<string, unknown> = {};
      try {
        parsed = (await response.json()) as Record<string, unknown>;
      } catch {
        parsed = {};
      }

      if (!response.ok) {
        const safeReason = typeof parsed['reason'] === 'string'
          ? parsed['reason'].slice(0, 120)
          : `HTTP ${response.status}`;
        this.logger.warn(
          JSON.stringify({ event: 'zoom_oauth_failed', status: response.status, reason: safeReason }),
        );
        throw new ServiceUnavailableException(`Zoom OAuth authentication failed (${safeReason})`);
      }

      const accessToken = typeof parsed['access_token'] === 'string' ? parsed['access_token'] : '';
      const expiresInSec = typeof parsed['expires_in'] === 'number' && parsed['expires_in'] > 0
        ? parsed['expires_in']
        : 3600;

      if (!accessToken) {
        throw new ServiceUnavailableException('Zoom OAuth response omitted access token');
      }

      const ttlMs = expiresInSec * 1000;
      const bufferMs = ttlMs > TOKEN_REFRESH_BUFFER_MS * 2 ? TOKEN_REFRESH_BUFFER_MS : Math.floor(ttlMs / 2);
      this.cachedToken = {
        cacheKey,
        accessToken,
        expiresAtMs: this.nowMs() + Math.max(1000, ttlMs - bufferMs),
      };
      return accessToken;
    })();

    this.inFlightToken = { cacheKey, promise: tokenPromise };
    try {
      return await tokenPromise;
    } finally {
      if (this.inFlightToken?.promise === tokenPromise) {
        this.inFlightToken = null;
      }
    }
  }

  private async zoomApiRequest<T>(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
    options: { allowNotFound?: boolean } = {},
  ): Promise<T | null> {
    let forceRefresh = false;

    for (let attempt = 0; attempt < 3; attempt++) {
      const token = await this.getAccessToken(forceRefresh);
      forceRefresh = false;

      const response = await this.fetchWithTimeout(`https://api.zoom.us/v2${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });

      if (response.status === 401 && attempt === 0) {
        this.cachedToken = null;
        forceRefresh = true;
        continue;
      }

      if (response.status === 429) {
        if (attempt < 2) {
          const retryAfterRaw = response.headers.get('retry-after');
          const retryAfterSec = retryAfterRaw ? Number(retryAfterRaw) : 1;
          const waitMs = Number.isFinite(retryAfterSec)
            ? Math.min(MAX_RETRY_AFTER_MS, Math.max(50, retryAfterSec * 1000))
            : 200;
          await this.sleep(waitMs);
          continue;
        }
        throw new ServiceUnavailableException('Zoom API rate limit exceeded; please retry shortly');
      }

      if ((response.status === 502 || response.status === 503 || response.status === 504) && attempt === 0 && method === 'GET') {
        await this.sleep(150);
        continue;
      }

      if (response.status === 404 && options.allowNotFound) {
        return null;
      }

      if (response.status === 204) {
        return null;
      }

      const text = await response.text();
      let parsed: Record<string, unknown> = {};
      if (text) {
        try {
          parsed = JSON.parse(text) as Record<string, unknown>;
        } catch {
          parsed = {};
        }
      }

      if (!response.ok) {
        const apiMessage = typeof parsed['message'] === 'string'
          ? parsed['message'].slice(0, 180)
          : `Zoom API returned HTTP ${response.status}`;
        this.logger.warn(
          JSON.stringify({
            event: 'zoom_api_error',
            method,
            path,
            status: response.status,
            message: apiMessage,
          }),
        );
        throw new ServiceUnavailableException(`Zoom API error: ${apiMessage}`);
      }

      return parsed as T;
    }

    throw new ServiceUnavailableException('Zoom API request failed after retries');
  }

  private mapMeeting(raw: Record<string, unknown>): ZoomMeetingRecord {
    const id = raw['id'] !== undefined && raw['id'] !== null ? String(raw['id']) : '';
    const joinUrl = typeof raw['join_url'] === 'string' ? raw['join_url'] : '';
    if (!id || !joinUrl) {
      throw new ServiceUnavailableException('Zoom API returned incomplete meeting details');
    }
    return {
      id,
      uuid: typeof raw['uuid'] === 'string' ? raw['uuid'] : undefined,
      hostId: typeof raw['host_id'] === 'string' ? raw['host_id'] : undefined,
      topic: typeof raw['topic'] === 'string' ? raw['topic'] : '',
      startTime: typeof raw['start_time'] === 'string' ? raw['start_time'] : '',
      duration: typeof raw['duration'] === 'number' ? raw['duration'] : 0,
      timezone: typeof raw['timezone'] === 'string' ? raw['timezone'] : 'Asia/Kolkata',
      status: typeof raw['status'] === 'string' ? raw['status'] : undefined,
      joinUrl,
      startUrl: typeof raw['start_url'] === 'string' ? raw['start_url'] : undefined,
      password: typeof raw['password'] === 'string' ? raw['password'] : undefined,
    };
  }

  async createMeeting(input: CreateZoomMeetingInput): Promise<ZoomMeetingRecord> {
    const cfg = this.requireActiveConfig({ requireHostUser: true });
    const payload = {
      topic: input.topic.trim().slice(0, 200),
      type: 2,
      start_time: input.startAt.toISOString(),
      duration: Math.max(5, Math.min(480, input.durationMinutes)),
      timezone: input.timezone || 'Asia/Kolkata',
      ...(input.agenda ? { agenda: input.agenda.trim().slice(0, 1500) } : {}),
      settings: {
        host_video: true,
        participant_video: false,
        join_before_host: false,
        mute_upon_entry: true,
        waiting_room: input.waitingRoom ?? true,
        auto_recording: 'none',
      },
    };

    const raw = await this.zoomApiRequest<Record<string, unknown>>(
      'POST',
      `/users/${encodeURIComponent(cfg.hostUserId)}/meetings`,
      payload,
    );
    if (!raw) {
      throw new ServiceUnavailableException('Zoom API returned empty meeting payload');
    }
    return this.mapMeeting(raw);
  }

  async getMeeting(meetingId: string): Promise<ZoomMeetingRecord> {
    this.requireActiveConfig();
    const raw = await this.zoomApiRequest<Record<string, unknown>>(
      'GET',
      `/meetings/${encodeURIComponent(meetingId)}`,
    );
    if (!raw) {
      throw new ServiceUnavailableException('Zoom meeting not found');
    }
    return this.mapMeeting(raw);
  }

  async updateMeeting(meetingId: string, input: UpdateZoomMeetingInput): Promise<ZoomMeetingRecord> {
    this.requireActiveConfig();
    const payload: Record<string, unknown> = {};
    if (input.topic !== undefined) payload['topic'] = input.topic.trim().slice(0, 200);
    if (input.startAt !== undefined) payload['start_time'] = input.startAt.toISOString();
    if (input.durationMinutes !== undefined) {
      payload['duration'] = Math.max(5, Math.min(480, input.durationMinutes));
    }
    if (input.timezone !== undefined) payload['timezone'] = input.timezone;
    if (input.agenda !== undefined) payload['agenda'] = input.agenda.trim().slice(0, 1500);

    await this.zoomApiRequest<Record<string, unknown>>(
      'PATCH',
      `/meetings/${encodeURIComponent(meetingId)}`,
      payload,
    );
    // Zoom PATCH /meetings/{id} returns 204 No Content; fetch fresh details including current join/start URLs.
    return this.getMeeting(meetingId);
  }

  async listMeetings(options: {
    type?: 'scheduled' | 'live' | 'upcoming' | 'upcoming_meetings' | 'previous_meetings';
    pageSize?: number;
    nextPageToken?: string;
  } = {}): Promise<{ meetings: ZoomMeetingRecord[]; nextPageToken: string | null }> {
    const cfg = this.requireActiveConfig({ requireHostUser: true });
    const params = new URLSearchParams({
      type: options.type ?? 'upcoming',
      page_size: String(Math.min(100, Math.max(1, options.pageSize ?? 30))),
    });
    if (options.nextPageToken) {
      params.set('next_page_token', options.nextPageToken);
    }

    const raw = await this.zoomApiRequest<Record<string, unknown>>(
      'GET',
      `/users/${encodeURIComponent(cfg.hostUserId)}/meetings?${params.toString()}`,
    );
    const items = Array.isArray(raw?.['meetings'])
      ? (raw['meetings'] as Array<Record<string, unknown>>)
      : [];
    return {
      meetings: items
        .filter((m) => m && m['id'] !== undefined && typeof m['join_url'] === 'string')
        .map((m) => this.mapMeeting(m)),
      nextPageToken: typeof raw?.['next_page_token'] === 'string' && raw['next_page_token']
        ? raw['next_page_token']
        : null,
    };
  }

  async cancelMeeting(meetingId: string): Promise<{ deleted: boolean }> {
    this.requireActiveConfig();
    await this.zoomApiRequest<void>(
      'DELETE',
      `/meetings/${encodeURIComponent(meetingId)}`,
      undefined,
      { allowNotFound: true },
    );
    return { deleted: true };
  }

  async checkApiConnectivity(): Promise<{ reachable: boolean; detail: string }> {
    const inspection = this.getConfigInspection();
    if (!inspection.enabled) {
      return { reachable: false, detail: 'ZOOM_ENABLED is false.' };
    }
    if (!inspection.oauthCredentialsConfigured || !inspection.hostUserConfigured) {
      return { reachable: false, detail: 'Zoom credentials or host user ID are not configured.' };
    }
    try {
      await this.listMeetings({ type: 'upcoming', pageSize: 1 });
      return { reachable: true, detail: 'Zoom Server-to-Server OAuth and Meetings API responded cleanly.' };
    } catch {
      return { reachable: false, detail: 'Zoom API connectivity check failed.' };
    }
  }

  private headerValue(
    headers: Record<string, string | string[] | undefined>,
    name: string,
  ): string {
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === lower) {
        if (Array.isArray(v)) return (v[0] ?? '').trim();
        if (typeof v === 'string') return v.trim();
      }
    }
    return '';
  }

  private verifyWebhookSignature(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
    webhookSecret: string,
    requestId = 'zoom-webhook',
  ): { timestampSec: number } {
    const signature = this.headerValue(headers, 'x-zm-signature');
    const timestampRaw = this.headerValue(headers, 'x-zm-request-timestamp');

    if (!signature || !timestampRaw || !/^\d{9,13}$/.test(timestampRaw)) {
      this.logger.warn(
        JSON.stringify({ event: 'zoom_webhook_rejected', reason: 'missing_or_malformed_headers', requestId }),
      );
      throw new UnauthorizedException('Missing or invalid Zoom webhook signature headers');
    }

    const timestampSec = timestampRaw.length > 10
      ? Math.floor(Number(timestampRaw) / 1000)
      : Number(timestampRaw);
    const nowSec = Math.floor(this.nowMs() / 1000);
    if (!Number.isFinite(timestampSec) || Math.abs(nowSec - timestampSec) > WEBHOOK_REPLAY_WINDOW_SECONDS) {
      this.logger.warn(
        JSON.stringify({ event: 'zoom_webhook_rejected', reason: 'outside_replay_window', requestId }),
      );
      throw new UnauthorizedException('Zoom webhook timestamp is outside the allowed replay window');
    }

    const messagePrefix = Buffer.from(`v0:${timestampRaw}:`, 'utf8');
    const expected = `v0=${createHmac('sha256', webhookSecret).update(messagePrefix).update(rawBody).digest('hex')}`;
    const normalizedSignature = /^v0=[0-9a-f]{64}$/i.test(signature)
      ? `v0=${signature.slice(3).toLowerCase()}`
      : signature;

    const actualBuf = Buffer.from(normalizedSignature, 'utf8');
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
      this.logger.warn(
        JSON.stringify({ event: 'zoom_webhook_rejected', reason: 'invalid_signature', requestId }),
      );
      throw new UnauthorizedException('Invalid Zoom webhook signature');
    }

    return { timestampSec };
  }

  private sanitizeWebhookPayload(
    eventType: string,
    eventTsRaw: number,
    obj: Record<string, unknown>,
  ): Prisma.InputJsonValue {
    const safeObject: Record<string, unknown> = {};
    for (const key of ['id', 'uuid', 'start_time', 'duration', 'topic', 'timezone', 'status'] as const) {
      const value = obj[key];
      if (value !== undefined && value !== null) {
        safeObject[key] = value;
      }
    }
    return {
      event: eventType,
      event_ts: eventTsRaw,
      payload: {
        object: safeObject,
      },
    } as Prisma.InputJsonValue;
  }

  private extractStoredObject(payload: unknown): Record<string, unknown> {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {};
    const top = payload as Record<string, unknown>;
    const inner = top['payload'];
    if (!inner || typeof inner !== 'object' || Array.isArray(inner)) return {};
    const obj = (inner as Record<string, unknown>)['object'];
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
    return obj as Record<string, unknown>;
  }

  async handleWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
    requestId = 'zoom-webhook',
  ) {
    if (!rawBody || rawBody.length === 0) {
      throw new BadRequestException('Raw request body is required for Zoom webhook verification');
    }

    const cfg = readZoomConfig(this.config);
    if (!cfg.webhookSecret) {
      this.logger.warn(JSON.stringify({ event: 'zoom_webhook_secret_missing', requestId }));
      throw new ServiceUnavailableException('Zoom webhook secret is not configured');
    }

    // Verify signature prior to JSON parsing whenever signature headers are supplied.
    const hasSigHeader = Boolean(this.headerValue(headers, 'x-zm-signature'));
    const hasTsHeader = Boolean(this.headerValue(headers, 'x-zm-request-timestamp'));
    let verifiedTimestampSec: number | null = null;
    if (hasSigHeader || hasTsHeader) {
      verifiedTimestampSec = this.verifyWebhookSignature(rawBody, headers, cfg.webhookSecret, requestId).timestampSec;
    }

    let body: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawBody.toString('utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Zoom webhook payload must be a JSON object');
      }
      body = parsed as Record<string, unknown>;
    } catch {
      throw new BadRequestException('Invalid Zoom webhook JSON payload');
    }

    const eventType = typeof body['event'] === 'string' ? body['event'].trim() : '';
    if (!eventType) {
      throw new BadRequestException('Missing Zoom webhook event type');
    }

    const payload =
      typeof body['payload'] === 'object' && body['payload'] !== null && !Array.isArray(body['payload'])
        ? (body['payload'] as Record<string, unknown>)
        : {};

    // Endpoint URL validation challenge (CRC): purely in-memory HMAC-SHA256 for sub-second response.
    if (eventType === 'endpoint.url_validation') {
      const plainToken = typeof payload['plainToken'] === 'string' ? payload['plainToken'] : '';
      if (
        !plainToken ||
        plainToken.length > 256 ||
        !/^[A-Za-z0-9._+/=-]{1,256}$/.test(plainToken) ||
        plainToken.startsWith('v0:')
      ) {
        throw new BadRequestException('Invalid Zoom url_validation plainToken');
      }
      const encryptedToken = createHmac('sha256', cfg.webhookSecret)
        .update(plainToken)
        .digest('hex');
      return {
        plainToken,
        encryptedToken,
      };
    }

    const timestampSec = verifiedTimestampSec ??
      this.verifyWebhookSignature(rawBody, headers, cfg.webhookSecret, requestId).timestampSec;

    const payloadHash = createHash('sha256').update(rawBody).digest('hex');
    const obj =
      typeof payload['object'] === 'object' && payload['object'] !== null && !Array.isArray(payload['object'])
        ? (payload['object'] as Record<string, unknown>)
        : {};
    const zoomMeetingId =
      obj['id'] !== undefined && obj['id'] !== null && String(obj['id']).trim().length > 0
        ? String(obj['id']).trim().slice(0, 64)
        : null;
    const trackingId = this.headerValue(headers, 'x-zm-trackingid');
    const eventTsRaw = typeof body['event_ts'] === 'number' && Number.isFinite(body['event_ts'])
      ? body['event_ts']
      : timestampSec * 1000;
    const eventTimestamp = new Date(eventTsRaw);
    const eventId = trackingId
      ? trackingId.slice(0, 128)
      : `${eventType}:${eventTsRaw}:${zoomMeetingId ?? 'none'}:${payloadHash.slice(0, 16)}`.slice(0, 128);
    const now = new Date(this.nowMs());
    const rowId = randomUUID();

    if (typeof this.prisma.zoomWebhookEvent?.createMany !== 'function') {
      throw new ServiceUnavailableException('Zoom webhook persistence store is unavailable');
    }

    let insertedCount = 0;
    try {
      const inserted = await this.prisma.zoomWebhookEvent.createMany({
        data: [
          {
            id: rowId,
            eventId,
            eventType: eventType.slice(0, 80),
            payloadHash,
            zoomMeetingId,
            eventTimestamp,
            payload: this.sanitizeWebhookPayload(eventType, eventTsRaw, obj),
            requestId: requestId.slice(0, 64),
            status: 'PENDING',
            attemptCount: 0,
            maxAttempts: WEBHOOK_MAX_ATTEMPTS,
            nextRetryAt: now,
            receivedAt: now,
            processedAt: now,
          },
        ],
        skipDuplicates: true,
      });
      insertedCount = inserted.count;
    } catch {
      this.logger.warn(
        JSON.stringify({ event: 'zoom_webhook_enqueue_failed', eventType, eventId, requestId }),
      );
      throw new ServiceUnavailableException('Unable to persist Zoom webhook event');
    }

    if (insertedCount === 0) {
      const existing = await this.prisma.zoomWebhookEvent
        .findFirst({
          where: { OR: [{ eventId }, { payloadHash }] },
          select: { id: true, status: true },
        })
        .catch(() => null);
      if (existing && (existing.status === 'PENDING' || existing.status === 'RETRY_SCHEDULED')) {
        void this.processWebhookEventById(existing.id).catch(() => {});
      }
      return { received: true, duplicate: true, eventType };
    }

    // Bound inline processing so Zoom always receives HTTP 200 well inside its 3-second window.
    const processPromise = this.processWebhookEventById(rowId);
    let ackTimer: ReturnType<typeof setTimeout> | undefined;
    const raceResult = await Promise.race([
      processPromise.then((res) => ({ timedOut: false as const, res })),
      new Promise<{ timedOut: true }>((resolve) => {
        ackTimer = setTimeout(() => resolve({ timedOut: true }), this.webhookAckDeadlineMs);
        ackTimer.unref?.();
      }),
    ]);
    if (ackTimer) clearTimeout(ackTimer);

    if (raceResult.timedOut) {
      void processPromise.catch(() => {});
      this.logger.warn(
        JSON.stringify({ event: 'zoom_webhook_async_ack', eventType, eventId, requestId }),
      );
      return {
        received: true,
        duplicate: false,
        queued: true,
        eventType,
        status: 'PROCESSING',
      };
    }

    return {
      received: true,
      duplicate: false,
      eventType,
      status: raceResult.res?.status ?? 'PROCESSED',
    };
  }

  async processWebhookEventById(
    id: string,
  ): Promise<{ status: 'PROCESSED' | 'IGNORED' | 'RETRY_SCHEDULED' | 'FAILED' } | null> {
    if (typeof this.prisma.zoomWebhookEvent?.updateMany !== 'function') {
      return null;
    }

    const claimNow = new Date(this.nowMs());
    const claimed = await this.prisma.zoomWebhookEvent.updateMany({
      where: {
        id,
        status: { in: ['PENDING', 'RETRY_SCHEDULED'] },
        OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: claimNow } }],
      },
      data: {
        status: 'PROCESSING',
        lockedAt: claimNow,
        lockedBy: this.workerId,
        lastAttemptAt: claimNow,
        attemptCount: { increment: 1 },
      },
    });
    if (claimed.count === 0) return null;

    const row = await this.prisma.zoomWebhookEvent.findUnique({ where: { id } });
    if (!row) return null;

    try {
      const processed = await this.prisma.$transaction(
        async (tx) => this.applyWebhookEventTx(tx, row),
        { timeout: 8_000 },
      );
      return { status: processed.status };
    } catch (err) {
      const failNow = new Date(this.nowMs());
      const errorSummary = err instanceof Error ? err.message.slice(0, 280) : 'Zoom webhook processing failed';
      const nextStatus: 'RETRY_SCHEDULED' | 'FAILED' =
        row.attemptCount < row.maxAttempts ? 'RETRY_SCHEDULED' : 'FAILED';
      const backoffMs = Math.min(300_000, 15_000 * Math.pow(2, Math.max(0, row.attemptCount - 1)));

      this.logger.warn(
        JSON.stringify({
          event: 'zoom_webhook_processing_error',
          eventId: row.eventId,
          eventType: row.eventType,
          attemptCount: row.attemptCount,
          nextStatus,
          requestId: row.requestId ?? 'zoom-webhook',
        }),
      );

      await this.prisma.zoomWebhookEvent
        .update({
          where: { id: row.id },
          data: {
            status: nextStatus,
            errorSummary,
            lockedAt: null,
            lockedBy: null,
            nextRetryAt: nextStatus === 'RETRY_SCHEDULED' ? new Date(failNow.getTime() + backoffMs) : null,
          },
        })
        .catch(() => {});

      if (nextStatus === 'FAILED' && typeof this.prisma.systemOperationEvent?.create === 'function') {
        await this.prisma.systemOperationEvent
          .create({
            data: {
              category: 'INTEGRATION',
              operationName: 'ZOOM_WEBHOOK_PROCESSING',
              status: 'FAILED',
              sanitizedMessage: `Zoom webhook ${row.eventType} failed after ${row.attemptCount} attempts`,
              metadata: {
                zoomWebhookEventId: row.id,
                eventType: row.eventType,
                zoomMeetingId: row.zoomMeetingId,
              },
              requestId: row.requestId ?? null,
            },
          })
          .catch(() => {});
      }

      return { status: nextStatus };
    }
  }

  private async applyWebhookEventTx(
    tx: Prisma.TransactionClient,
    row: {
      id: string;
      eventType: string;
      zoomMeetingId: string | null;
      payload: unknown;
      requestId: string | null;
    },
  ): Promise<{ status: 'PROCESSED' | 'IGNORED' }> {
    const now = new Date(this.nowMs());
    const eventType = row.eventType;
    const zoomMeetingId = row.zoomMeetingId;
    const obj = this.extractStoredObject(row.payload);
    const zoomMeetingUuid =
      typeof obj['uuid'] === 'string' && obj['uuid'].trim().length > 0
        ? obj['uuid'].trim().slice(0, 128)
        : null;

    let status: 'PROCESSED' | 'IGNORED' = 'PROCESSED';
    let syncedTargetId: string | null = null;
    let syncedResource = 'zoom_webhook';

    const session = zoomMeetingId
      ? await tx.liveSession.findUnique({ where: { zoomMeetingId } })
      : null;
    const booking = !session && zoomMeetingId
      ? await tx.booking.findUnique({ where: { zoomMeetingId } })
      : null;

    if (eventType === 'meeting.started') {
      if (
        session &&
        session.sessionStatus !== 'COMPLETED' &&
        session.sessionStatus !== 'CANCELLED' &&
        session.zoomMeetingStatus !== 'ENDED' &&
        session.zoomMeetingStatus !== 'CANCELLED'
      ) {
        syncedTargetId = session.id;
        syncedResource = 'live_session';
        await tx.liveSession.update({
          where: { id: session.id },
          data: {
            ...(session.sessionStatus === 'SCHEDULED' ? { sessionStatus: 'LIVE' } : {}),
            zoomMeetingStatus: 'STARTED',
            ...(zoomMeetingUuid ? { zoomMeetingUuid } : {}),
            zoomSyncError: null,
            zoomLastSyncedAt: now,
          },
        });
      } else if (
        booking &&
        booking.status !== 'COMPLETED' &&
        booking.status !== 'CANCELLED' &&
        booking.zoomMeetingStatus !== 'ENDED' &&
        booking.zoomMeetingStatus !== 'CANCELLED'
      ) {
        syncedTargetId = booking.id;
        syncedResource = 'booking';
        await tx.booking.update({
          where: { id: booking.id },
          data: {
            zoomMeetingStatus: 'STARTED',
            ...(zoomMeetingUuid ? { zoomMeetingUuid } : {}),
            zoomSyncError: null,
            zoomLastSyncedAt: now,
          },
        });
      } else {
        status = 'IGNORED';
      }
    } else if (eventType === 'meeting.ended') {
      if (session) {
        syncedTargetId = session.id;
        syncedResource = 'live_session';
        await tx.liveSession.update({
          where: { id: session.id },
          data: {
            ...(session.sessionStatus === 'SCHEDULED' || session.sessionStatus === 'LIVE'
              ? { sessionStatus: 'COMPLETED' }
              : {}),
            zoomMeetingStatus: 'ENDED',
            ...(zoomMeetingUuid ? { zoomMeetingUuid } : {}),
            zoomSyncError: null,
            zoomLastSyncedAt: now,
          },
        });
      } else if (booking) {
        syncedTargetId = booking.id;
        syncedResource = 'booking';
        await tx.booking.update({
          where: { id: booking.id },
          data: {
            ...(booking.status === 'CONFIRMED' ? { status: 'COMPLETED' } : {}),
            zoomMeetingStatus: 'ENDED',
            ...(zoomMeetingUuid ? { zoomMeetingUuid } : {}),
            zoomSyncError: null,
            zoomLastSyncedAt: now,
          },
        });
      } else {
        status = 'IGNORED';
      }
    } else if (eventType === 'meeting.updated') {
      const startRaw = typeof obj['start_time'] === 'string' ? new Date(obj['start_time']) : null;
      const hasValidStart = Boolean(startRaw && !isNaN(startRaw.getTime()));
      const rawDuration = typeof obj['duration'] === 'number' && obj['duration'] >= 5 && obj['duration'] <= 480
        ? Math.round(obj['duration'])
        : null;
      const topic = typeof obj['topic'] === 'string' && obj['topic'].trim().length >= 2
        ? obj['topic'].trim().slice(0, 200)
        : null;
      const timezone = typeof obj['timezone'] === 'string' && obj['timezone'].trim().length > 0
        ? obj['timezone'].trim().slice(0, 64)
        : null;

      if (session && session.sessionStatus !== 'CANCELLED' && session.sessionStatus !== 'COMPLETED') {
        syncedTargetId = session.id;
        syncedResource = 'live_session';
        const nextStartAt = hasValidStart ? startRaw! : session.startAt;
        const nextDuration = rawDuration ?? session.durationMinutes;
        const nextEndAt = new Date(nextStartAt.getTime() + nextDuration * 60_000);
        const startChanged = nextStartAt.getTime() !== session.startAt.getTime();

        await tx.liveSession.update({
          where: { id: session.id },
          data: {
            ...(topic ? { title: topic } : {}),
            ...(timezone ? { timezone } : {}),
            startAt: nextStartAt,
            durationMinutes: nextDuration,
            endAt: nextEndAt,
            zoomLastSyncedAt: now,
            zoomSyncError: null,
          },
        });

        if (startChanged) {
          const reminderInstant = new Date(nextStartAt.getTime() - 60 * 60 * 1000);
          if (reminderInstant > now) {
            await tx.reminderPreference.updateMany({
              where: { entityType: 'LIVE_SESSION', entityId: session.id, status: 'PENDING' },
              data: { scheduledFor: reminderInstant },
            });
          }
          if (typeof this.notifications?.prepareLiveSessionRescheduled === 'function') {
            await this.notifications.prepareLiveSessionRescheduled(
              {
                id: session.id,
                title: topic ?? session.title,
                previousStartAt: session.startAt,
                newStartAt: nextStartAt,
                timezone: timezone ?? session.timezone,
              },
              tx,
            );
          }
        }
      } else if (booking && booking.status === 'CONFIRMED') {
        syncedTargetId = booking.id;
        syncedResource = 'booking';
        const nextStartAt = hasValidStart ? startRaw! : booking.startAt;
        const durationMs = booking.endAt.getTime() - booking.startAt.getTime();
        const nextEndAt = rawDuration
          ? new Date(nextStartAt.getTime() + rawDuration * 60_000)
          : new Date(nextStartAt.getTime() + durationMs);
        const startChanged = nextStartAt.getTime() !== booking.startAt.getTime();
        const updatedBooking = await tx.booking.update({
          where: { id: booking.id },
          data: {
            startAt: nextStartAt,
            endAt: nextEndAt,
            zoomLastSyncedAt: now,
            zoomSyncError: null,
          },
          include: { service: { select: { title: true } } },
        });
        if (startChanged) {
          const reminderInstant = new Date(nextStartAt.getTime() - 60 * 60 * 1000);
          if (reminderInstant > now) {
            await tx.reminderPreference.updateMany({
              where: { entityType: 'BOOKING', entityId: booking.id, status: 'PENDING' },
              data: { scheduledFor: reminderInstant },
            });
          }
          if (typeof this.notifications?.prepareBookingRescheduled === 'function') {
            await this.notifications.prepareBookingRescheduled(
              {
                id: booking.id,
                userId: booking.userId,
                serviceTitle: updatedBooking.service.title,
                previousStartAt: booking.startAt,
                newStartAt: nextStartAt,
              },
              tx,
            );
          }
        }
      } else {
        status = 'IGNORED';
      }
    } else if (eventType === 'meeting.deleted' || eventType === 'meeting.permanently_deleted') {
      if (session) {
        syncedTargetId = session.id;
        syncedResource = 'live_session';
        await tx.liveSession.update({
          where: { id: session.id },
          data: {
            ...(session.sessionStatus !== 'COMPLETED' ? { sessionStatus: 'CANCELLED' } : {}),
            zoomMeetingStatus: 'CANCELLED',
            cancelledAt: session.cancelledAt ?? now,
            cancellationReason: session.cancellationReason ?? 'Cancelled via Zoom',
            zoomLastSyncedAt: now,
            zoomSyncError: null,
          },
        });
        await tx.reminderPreference.updateMany({
          where: { entityType: 'LIVE_SESSION', entityId: session.id, status: 'PENDING' },
          data: { status: 'CANCELLED' },
        });
        if (typeof this.notifications?.prepareLiveSessionCancelled === 'function') {
          await this.notifications.prepareLiveSessionCancelled(
            { id: session.id, title: session.title, reason: 'Cancelled via Zoom' },
            tx,
          );
        }
      } else if (booking) {
        syncedTargetId = booking.id;
        syncedResource = 'booking';
        await tx.booking.update({
          where: { id: booking.id },
          data: {
            zoomMeetingStatus: 'CANCELLED',
            zoomLastSyncedAt: now,
            zoomSyncError: null,
          },
        });
      } else {
        status = 'IGNORED';
      }
    } else {
      status = 'IGNORED';
    }

    await tx.zoomWebhookEvent.update({
      where: { id: row.id },
      data: {
        status,
        errorSummary: null,
        lockedAt: null,
        lockedBy: null,
        nextRetryAt: null,
        processedAt: now,
      },
    });

    if (typeof this.audit?.record === 'function') {
      await this.audit.record(
        {
          actorUserId: null,
          actorRole: null,
          actionType: `ZOOM_WEBHOOK_${eventType.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`,
          targetResource: syncedResource,
          targetId: syncedTargetId ?? zoomMeetingId,
          updatedValues: {
            eventType,
            status,
            zoomMeetingId,
          },
          result: 'SUCCESS',
          requestId: row.requestId ?? 'zoom-webhook',
        },
        tx,
      );
    }

    return { status };
  }

  async runWebhookWorkerTick(): Promise<{ recovered: number; processed: number }> {
    if (this.webhookTickRunning || typeof this.prisma.zoomWebhookEvent?.findMany !== 'function') {
      return { recovered: 0, processed: 0 };
    }
    this.webhookTickRunning = true;
    try {
      const now = new Date(this.nowMs());
      const staleCutoff = new Date(now.getTime() - WEBHOOK_STALE_LOCK_MS);

      const staleRows = await this.prisma.zoomWebhookEvent.findMany({
        where: {
          status: 'PROCESSING',
          lockedAt: { lt: staleCutoff },
        },
        select: { id: true, attemptCount: true, maxAttempts: true },
        take: 25,
      });

      let recovered = 0;
      for (const stale of staleRows) {
        const nextStatus = stale.attemptCount < stale.maxAttempts ? 'RETRY_SCHEDULED' : 'FAILED';
        const res = await this.prisma.zoomWebhookEvent.updateMany({
          where: { id: stale.id, status: 'PROCESSING', lockedAt: { lt: staleCutoff } },
          data: {
            status: nextStatus,
            lockedAt: null,
            lockedBy: null,
            nextRetryAt: nextStatus === 'RETRY_SCHEDULED' ? now : null,
            errorSummary: 'Recovered from stale webhook worker lock',
          },
        });
        recovered += res.count;
      }

      const due = await this.prisma.zoomWebhookEvent.findMany({
        where: {
          status: { in: ['PENDING', 'RETRY_SCHEDULED'] },
          OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }],
        },
        orderBy: [{ nextRetryAt: 'asc' }, { receivedAt: 'asc' }],
        take: 20,
        select: { id: true },
      });

      let processed = 0;
      for (const item of due) {
        const res = await this.processWebhookEventById(item.id);
        if (res && (res.status === 'PROCESSED' || res.status === 'IGNORED')) {
          processed += 1;
        }
      }

      return { recovered, processed };
    } catch {
      this.logger.warn(JSON.stringify({ event: 'zoom_webhook_worker_tick_error' }));
      return { recovered: 0, processed: 0 };
    } finally {
      this.webhookTickRunning = false;
    }
  }

  extractMeetingNumber(meetingIdOrUrl?: string | null): string | null {
    if (!meetingIdOrUrl) return null;
    const trimmed = meetingIdOrUrl.trim();
    if (!trimmed) return null;
    const urlMatch = /zoom\.us\/[jw]\/(\d+)/i.exec(trimmed);
    const digits = (urlMatch?.[1] ?? trimmed).replace(/[^0-9]/g, '');
    return digits.length >= 6 ? digits : null;
  }

  generateMeetingSdkJwt(meetingNumber: string, role: 0 | 1 = 0): string {
    const cfg = readZoomConfig(this.config);
    if (!cfg.meetingSdkKey || !cfg.meetingSdkSecret) {
      throw new ServiceUnavailableException({
        code: 'ZOOM_SDK_NOT_CONFIGURED',
        message: 'In-app live classroom SDK credentials are not configured on the server yet',
      });
    }
    const cleanMeetingNumber = this.extractMeetingNumber(meetingNumber);
    if (!cleanMeetingNumber) {
      throw new ServiceUnavailableException({
        code: 'ZOOM_MEETING_UNAVAILABLE',
        message: 'Live class room identifier is not ready yet',
      });
    }

    const iat = Math.floor(this.nowMs() / 1000) - 30;
    const exp = iat + 60 * 60;
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        appKey: cfg.meetingSdkKey,
        sdkKey: cfg.meetingSdkKey,
        mn: cleanMeetingNumber,
        role: role === 1 ? 1 : 0,
        iat,
        exp,
        tokenExp: exp,
      }),
    ).toString('base64url');

    const signature = createHmac('sha256', cfg.meetingSdkSecret)
      .update(`${header}.${payload}`)
      .digest('base64url');
    return `${header}.${payload}.${signature}`;
  }

  generateMeetingSdkJoinPayload(params: {
    meetingIdOrUrl?: string | null;
    passcode?: string | null;
    displayName?: string | null;
    customMeetingTitle?: string | null;
  }): {
    provider: 'zoom_meeting_sdk';
    sdkJwt: string;
    meetingNumber: string;
    passcode: string | null;
    displayName: string;
    customMeetingTitle: string;
  } {
    const meetingNumber = this.extractMeetingNumber(params.meetingIdOrUrl);
    if (!meetingNumber) {
      throw new ServiceUnavailableException({
        code: 'ZOOM_MEETING_UNAVAILABLE',
        message: 'Live class room is not ready for this session yet',
      });
    }
    const sdkJwt = this.generateMeetingSdkJwt(meetingNumber, 0);
    const cleanDisplayName = (params.displayName ?? '').trim().slice(0, 64) || 'Participant';
    const customMeetingTitle = (params.customMeetingTitle ?? '').trim().slice(0, 120) || 'Live Healing Session';
    const passcode = (params.passcode ?? '').trim() || null;

    return {
      provider: 'zoom_meeting_sdk',
      sdkJwt,
      meetingNumber,
      passcode,
      displayName: cleanDisplayName,
      customMeetingTitle,
    };
  }
}
