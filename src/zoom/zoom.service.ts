import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../database/prisma.service.js';
import { AuditService } from '../admin/audit.service.js';
import { NotificationHooksService } from '../notifications/notification-hooks.service.js';
import { inspectZoomConfiguration, readZoomConfig, type ZoomConfigValues } from './zoom-config.js';

export const ZOOM_HTTP_TRANSPORT = Symbol('ZOOM_HTTP_TRANSPORT');
export const ZOOM_CLOCK = Symbol('ZOOM_CLOCK');
export const ZOOM_REQUEST_TIMEOUT_MS = Symbol('ZOOM_REQUEST_TIMEOUT_MS');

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
const TOKEN_REFRESH_BUFFER_MS = 60_000;
const WEBHOOK_REPLAY_WINDOW_SECONDS = 300;
const MAX_RETRY_AFTER_MS = 1_500;

@Injectable()
export class ZoomService {
  private readonly logger = new Logger(ZoomService.name);
  private readonly transport: ZoomHttpTransport;
  private readonly nowMs: () => number;
  private readonly timeoutMs: number;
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
  ) {
    this.transport = transport ?? ((url, init) => fetch(url, init));
    this.nowMs = clock ?? (() => Date.now());
    this.timeoutMs = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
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
  ): { timestampSec: number } {
    const signature = this.headerValue(headers, 'x-zm-signature');
    const timestampRaw = this.headerValue(headers, 'x-zm-request-timestamp');

    if (!signature || !timestampRaw || !/^\d{9,13}$/.test(timestampRaw)) {
      throw new UnauthorizedException('Missing or invalid Zoom webhook signature headers');
    }

    const timestampSec = timestampRaw.length > 10
      ? Math.floor(Number(timestampRaw) / 1000)
      : Number(timestampRaw);
    const nowSec = Math.floor(this.nowMs() / 1000);
    if (!Number.isFinite(timestampSec) || Math.abs(nowSec - timestampSec) > WEBHOOK_REPLAY_WINDOW_SECONDS) {
      throw new UnauthorizedException('Zoom webhook timestamp is outside the allowed replay window');
    }

    const message = `v0:${timestampRaw}:${rawBody.toString('utf8')}`;
    const expected = `v0=${createHmac('sha256', webhookSecret).update(message).digest('hex')}`;

    const actualBuf = Buffer.from(signature, 'utf8');
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
      throw new UnauthorizedException('Invalid Zoom webhook signature');
    }

    return { timestampSec };
  }

  async handleWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
    requestId = 'zoom-webhook',
  ) {
    const cfg = readZoomConfig(this.config);
    if (!cfg.webhookSecret) {
      throw new ServiceUnavailableException('Zoom webhook secret is not configured');
    }

    let body: Record<string, unknown>;
    try {
      body = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>;
    } catch {
      throw new BadRequestException('Invalid Zoom webhook JSON payload');
    }

    const eventType = typeof body['event'] === 'string' ? body['event'].trim() : '';
    if (!eventType) {
      throw new BadRequestException('Missing Zoom webhook event type');
    }

    const payload =
      typeof body['payload'] === 'object' && body['payload'] !== null
        ? (body['payload'] as Record<string, unknown>)
        : {};

    // Endpoint URL validation challenge (CRC)
    if (eventType === 'endpoint.url_validation') {
      const hasSigHeader = Boolean(this.headerValue(headers, 'x-zm-signature'));
      if (hasSigHeader) {
        this.verifyWebhookSignature(rawBody, headers, cfg.webhookSecret);
      }
      const plainToken = typeof payload['plainToken'] === 'string' ? payload['plainToken'] : '';
      if (!plainToken || plainToken.length > 256) {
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

    const { timestampSec } = this.verifyWebhookSignature(rawBody, headers, cfg.webhookSecret);

    const payloadHash = createHash('sha256').update(rawBody).digest('hex');
    const obj =
      typeof payload['object'] === 'object' && payload['object'] !== null
        ? (payload['object'] as Record<string, unknown>)
        : {};
    const zoomMeetingId =
      obj['id'] !== undefined && obj['id'] !== null && String(obj['id']).trim().length > 0
        ? String(obj['id']).trim()
        : null;
    const zoomMeetingUuid =
      typeof obj['uuid'] === 'string' && obj['uuid'].trim().length > 0
        ? obj['uuid'].trim()
        : null;
    const trackingId = this.headerValue(headers, 'x-zm-trackingid');
    const eventTsRaw = typeof body['event_ts'] === 'number' ? body['event_ts'] : timestampSec * 1000;
    const eventTimestamp = Number.isFinite(eventTsRaw) ? new Date(eventTsRaw) : new Date(timestampSec * 1000);
    const eventId = trackingId
      ? trackingId.slice(0, 128)
      : `${eventType}:${eventTsRaw}:${zoomMeetingId ?? 'none'}:${payloadHash.slice(0, 16)}`;

    return this.prisma.$transaction(async (tx) => {
      const duplicate = await tx.zoomWebhookEvent.findFirst({
        where: { OR: [{ eventId }, { payloadHash }] },
      });
      if (duplicate) {
        return { received: true, duplicate: true, eventType };
      }

      const now = new Date(this.nowMs());
      let status: 'PROCESSED' | 'IGNORED' = 'PROCESSED';
      const errorSummary: string | null = null;
      let syncedTargetId: string | null = null;
      let syncedResource = 'zoom_webhook';

      const session = zoomMeetingId
        ? await tx.liveSession.findUnique({ where: { zoomMeetingId } })
        : null;
      const booking = !session && zoomMeetingId
        ? await tx.booking.findUnique({ where: { zoomMeetingId } })
        : null;

      if (eventType === 'meeting.started') {
        if (session) {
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
        } else if (booking) {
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
          await this.notifications.prepareLiveSessionCancelled(
            { id: session.id, title: session.title, reason: 'Cancelled via Zoom' },
            tx,
          );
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

      await tx.zoomWebhookEvent.create({
        data: {
          eventId,
          eventType,
          payloadHash,
          zoomMeetingId,
          eventTimestamp,
          status,
          errorSummary,
          processedAt: now,
        },
      });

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
          requestId,
        },
        tx,
      );

      return { received: true, duplicate: false, eventType, status };
    });
  }
}
