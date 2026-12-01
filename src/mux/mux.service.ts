import { createHash } from 'node:crypto';
import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Mux from '@mux/mux-node';
import type { Prisma, User, VideoProcessingStatus } from '../generated/prisma/client.js';
import { PrismaService } from '../database/prisma.service.js';
import { AuditService } from '../admin/audit.service.js';
import { allowedOrigins } from '../config/environment.js';
import { inspectMuxConfiguration, normalizeMuxPrivateKey, readMuxConfig } from './mux-config.js';

export interface MuxClientLike {
  video: {
    uploads: {
      create(body: {
        cors_origin: string;
        timeout?: number;
        new_asset_settings: { playback_policies: Array<'signed' | 'public'>; passthrough?: string };
      }): Promise<{ id: string; url?: string; status: string; asset_id?: string; error?: { message?: string } }>;
      retrieve(uploadId: string): Promise<{ id: string; status: string; asset_id?: string; error?: { message?: string } }>;
      cancel(uploadId: string): Promise<{ id: string; status: string }>;
    };
    assets: {
      retrieve(assetId: string): Promise<{
        id: string;
        status: string;
        duration?: number;
        passthrough?: string;
        playback_ids?: Array<{ id: string; policy: string }>;
        errors?: { messages?: string[] };
      }>;
      delete(assetId: string): Promise<void>;
      list(query?: { limit?: number }): Promise<{ data?: unknown[] } | AsyncIterable<unknown>>;
    };
  };
  jwt: {
    signPlaybackId(playbackId: string, config?: { type?: 'video'; expiration?: string }): Promise<string>;
  };
  webhooks: {
    unwrap(
      body: string | Uint8Array | ArrayBuffer,
      headers: Record<string, string | string[] | undefined>,
      secret?: string,
    ): Promise<{
      id?: string;
      type: string;
      created_at?: string;
      data: Record<string, unknown>;
    }>;
  };
}

export const MUX_CLIENT_FACTORY = Symbol('MUX_CLIENT_FACTORY');

export type MuxClientFactory = (opts: {
  tokenId: string;
  tokenSecret: string;
  jwtSigningKey?: string;
  jwtPrivateKey?: string;
  webhookSecret?: string;
}) => MuxClientLike;

const ALLOWED_VIDEO_MIME_TYPES = new Set([
  'video/mp4',
  'video/quicktime',
  'video/webm',
  'video/x-matroska',
  'video/mpeg',
]);

const MAX_VIDEO_SIZE_BYTES = 5 * 1024 * 1024 * 1024; // 5 GiB

@Injectable()
export class MuxService {
  private readonly factory: MuxClientFactory;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly audit: AuditService,
    @Optional() @Inject(MUX_CLIENT_FACTORY) factory?: MuxClientFactory,
  ) {
    this.factory =
      factory ??
      ((opts) =>
        new Mux({
          tokenId: opts.tokenId,
          tokenSecret: opts.tokenSecret,
          jwtSigningKey: opts.jwtSigningKey,
          jwtPrivateKey: opts.jwtPrivateKey,
          webhookSecret: opts.webhookSecret,
          timeout: 8000,
          maxRetries: 1,
        }) as unknown as MuxClientLike);
  }

  getConfigInspection() {
    return inspectMuxConfiguration(this.config);
  }

  private getClient(options: { requireEnabled?: boolean; requireSigning?: boolean; requireWebhook?: boolean } = {}): {
    client: MuxClientLike;
    webhookSecret: string;
  } {
    const cfg = readMuxConfig(this.config);
    if (options.requireEnabled !== false && !cfg.enabled) {
      throw new ServiceUnavailableException('Video streaming service is currently disabled.');
    }
    if (!cfg.tokenId || !cfg.tokenSecret) {
      throw new ServiceUnavailableException('Video service is currently unavailable.');
    }

    let normalizedKey: string | undefined;
    if (options.requireSigning) {
      if (!cfg.signingKeyId || !cfg.signingPrivateKeyRaw) {
        throw new ServiceUnavailableException('Video playback protection is not configured.');
      }
      try {
        normalizedKey = normalizeMuxPrivateKey(cfg.signingPrivateKeyRaw);
      } catch {
        throw new ServiceUnavailableException('Video playback protection configuration is invalid.');
      }
    }

    if (options.requireWebhook && !cfg.webhookSecret) {
      throw new ServiceUnavailableException('Video status updates configuration is incomplete.');
    }

    const client = this.factory({
      tokenId: cfg.tokenId,
      tokenSecret: cfg.tokenSecret,
      jwtSigningKey: cfg.signingKeyId || undefined,
      jwtPrivateKey: normalizedKey,
      webhookSecret: cfg.webhookSecret || undefined,
    });
    return { client, webhookSecret: cfg.webhookSecret };
  }

  private resolveUploadCorsOrigin(requestedOrigin?: string): string {
    const origins = allowedOrigins(this.config.get<string>('CORS_ALLOWED_ORIGINS') ?? '');
    const env = this.config.get<string>('NODE_ENV') ?? 'development';
    const trimmed = requestedOrigin?.trim();
    if (trimmed) {
      try {
        const parsed = new URL(trimmed);
        if (parsed.origin === trimmed) {
          if (origins.includes(trimmed)) return trimmed;
          if (
            env !== 'production' &&
            parsed.protocol === 'http:' &&
            (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
          ) {
            return trimmed;
          }
        }
      } catch {
        // Ignore malformed requestedOrigin and fall back safely.
      }
    }
    if (origins.length > 0) return origins[0]!;
    if (env === 'production') {
      throw new ServiceUnavailableException('CORS_ALLOWED_ORIGINS must be configured for browser uploads in production');
    }
    return 'http://127.0.0.1:4173';
  }

  private validateUploadInput(input: {
    fileName?: string;
    mimeType?: string;
    fileSizeBytes?: number;
  }): void {
    if (input.mimeType && !ALLOWED_VIDEO_MIME_TYPES.has(input.mimeType.toLowerCase())) {
      throw new BadRequestException('Unsupported video format. Allowed: MP4, MOV, WebM, MKV, MPEG.');
    }
    if (input.fileSizeBytes !== undefined) {
      if (!Number.isFinite(input.fileSizeBytes) || input.fileSizeBytes <= 0 || input.fileSizeBytes > MAX_VIDEO_SIZE_BYTES) {
        throw new BadRequestException('Video file size must be between 1 byte and 5 GB.');
      }
    }
    if (input.fileName && input.fileName.length > 200) {
      throw new BadRequestException('Video filename is too long.');
    }
  }

  private async syncCourseDuration(tx: Prisma.TransactionClient, courseId: string): Promise<void> {
    const agg = await tx.lesson.aggregate({
      where: { courseId, publicationStatus: { not: 'ARCHIVED' } },
      _sum: { durationSeconds: true },
    });
    await tx.course.update({
      where: { id: courseId },
      data: { durationSeconds: agg._sum.durationSeconds ?? 0 },
    });
  }

  async createDirectUpload(
    actor: User,
    courseId: string,
    lessonId: string,
    input: {
      fileName?: string;
      mimeType?: string;
      fileSizeBytes?: number;
      videoTitle?: string;
      videoDescription?: string;
      replaceExisting?: boolean;
      corsOrigin?: string;
    },
    requestId: string,
  ) {
    this.validateUploadInput(input);
    const lesson = await this.prisma.lesson.findFirst({ where: { id: lessonId, courseId } });
    if (!lesson) throw new NotFoundException('Lesson not found');

    if ((lesson.muxAssetId || lesson.videoProcessingStatus === 'READY') && !input.replaceExisting) {
      throw new BadRequestException('Lesson already has a video asset. Confirm replacement before uploading.');
    }

    const { client } = this.getClient({ requireEnabled: true });
    const corsOrigin = this.resolveUploadCorsOrigin(input.corsOrigin);

    let upload: { id: string; url?: string; status: string };
    try {
      upload = await client.video.uploads.create({
        cors_origin: corsOrigin,
        timeout: 3600,
        new_asset_settings: {
          playback_policies: ['signed'],
          passthrough: lesson.id,
        },
      });
    } catch {
      throw new ServiceUnavailableException('Unable to prepare video upload. Please try again.');
    }

    if (!upload.id || !upload.url) {
      throw new ServiceUnavailableException('Unable to prepare video upload URL. Please try again.');
    }

    const now = new Date();
    const updated = await this.prisma.$transaction(async (tx) => {
      if (lesson.muxAssetId || lesson.muxUploadId || lesson.muxPlaybackId) {
        await tx.lessonVideoHistory.create({
          data: {
            lessonId: lesson.id,
            muxUploadId: lesson.muxUploadId,
            muxAssetId: lesson.muxAssetId,
            muxPlaybackId: lesson.muxPlaybackId,
            playbackPolicy: lesson.muxPlaybackPolicy,
            processingStatus: lesson.videoProcessingStatus,
            durationSeconds: lesson.durationSeconds,
            action: 'REPLACED',
            errorSummary: lesson.videoErrorSummary,
            actorUserId: actor.id,
          },
        });
      }

      const nextLesson = await tx.lesson.update({
        where: { id: lesson.id },
        data: {
          mediaProvider: 'mux',
          muxUploadId: upload.id,
          muxAssetId: null,
          muxPlaybackId: null,
          muxPlaybackPolicy: 'signed',
          videoProcessingStatus: 'UPLOADING',
          videoErrorSummary: null,
          uploadRequestedAt: now,
          videoLastSyncedAt: now,
          ...(input.videoTitle !== undefined ? { videoTitle: input.videoTitle.trim() || null } : {}),
          ...(input.videoDescription !== undefined ? { videoDescription: input.videoDescription.trim() || null } : {}),
        },
      });

      await tx.lessonVideoHistory.create({
        data: {
          lessonId: lesson.id,
          muxUploadId: upload.id,
          playbackPolicy: 'signed',
          processingStatus: 'UPLOADING',
          action: 'CREATED',
          actorUserId: actor.id,
        },
      });

      await this.audit.record(
        {
          actorUserId: actor.id,
          actorRole: actor.role,
          actionType: 'MUX_DIRECT_UPLOAD_CREATE',
          targetResource: 'lesson',
          targetId: lesson.id,
          previousValues: {
            muxAssetId: lesson.muxAssetId,
            videoProcessingStatus: lesson.videoProcessingStatus,
          },
          updatedValues: {
            muxUploadId: upload.id,
            playbackPolicy: 'signed',
            videoProcessingStatus: 'UPLOADING',
          },
          result: 'SUCCESS',
          requestId,
        },
        tx,
      );

      return nextLesson;
    });

    return {
      lessonId: updated.id,
      uploadId: upload.id,
      uploadUrl: upload.url,
      corsOrigin,
      playbackPolicy: 'signed',
      status: updated.videoProcessingStatus,
      expiresInSeconds: 3600,
    };
  }

  async cancelDirectUpload(actor: User, courseId: string, lessonId: string, requestId: string) {
    const lesson = await this.prisma.lesson.findFirst({ where: { id: lessonId, courseId } });
    if (!lesson) throw new NotFoundException('Lesson not found');
    if (!lesson.muxUploadId || lesson.videoProcessingStatus !== 'UPLOADING') {
      throw new BadRequestException('No active direct upload to cancel for this lesson');
    }

    const { client } = this.getClient({ requireEnabled: true });
    try {
      await client.video.uploads.cancel(lesson.muxUploadId);
    } catch {
      throw new ServiceUnavailableException('Could not cancel upload; upload may have already completed');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const next = await tx.lesson.update({
        where: { id: lesson.id },
        data: {
          videoProcessingStatus: 'CANCELLED',
          videoLastSyncedAt: new Date(),
        },
      });
      await tx.lessonVideoHistory.create({
        data: {
          lessonId: lesson.id,
          muxUploadId: lesson.muxUploadId,
          processingStatus: 'CANCELLED',
          action: 'CANCELLED',
          actorUserId: actor.id,
        },
      });
      await this.audit.record(
        {
          actorUserId: actor.id,
          actorRole: actor.role,
          actionType: 'MUX_DIRECT_UPLOAD_CANCEL',
          targetResource: 'lesson',
          targetId: lesson.id,
          previousValues: { muxUploadId: lesson.muxUploadId, videoProcessingStatus: lesson.videoProcessingStatus },
          updatedValues: { videoProcessingStatus: 'CANCELLED' },
          result: 'SUCCESS',
          requestId,
        },
        tx,
      );
      return next;
    });

    return updated;
  }

  async refreshLessonVideoStatus(actor: User, courseId: string, lessonId: string, requestId: string) {
    const lesson = await this.prisma.lesson.findFirst({ where: { id: lessonId, courseId } });
    if (!lesson) throw new NotFoundException('Lesson not found');
    if (!lesson.muxUploadId && !lesson.muxAssetId) {
      throw new BadRequestException('Lesson has no uploaded video to refresh');
    }

    const { client } = this.getClient({ requireEnabled: true });
    let assetId = lesson.muxAssetId;
    let status: VideoProcessingStatus = lesson.videoProcessingStatus;
    let errorSummary: string | null = lesson.videoErrorSummary;
    let playbackId = lesson.muxPlaybackId;
    let durationSeconds = lesson.durationSeconds;
    let readyAt = lesson.videoReadyAt;

    if (!assetId && lesson.muxUploadId) {
      const upload = await client.video.uploads.retrieve(lesson.muxUploadId);
      if (upload.asset_id) {
        assetId = upload.asset_id;
        status = 'PROCESSING';
      } else if (upload.status === 'errored' || upload.status === 'timed_out') {
        status = 'FAILED';
        errorSummary = upload.error?.message?.slice(0, 300) ?? `Upload ${upload.status}`;
      } else if (upload.status === 'cancelled') {
        status = 'CANCELLED';
      }
    }

    if (assetId) {
      const asset = await client.video.assets.retrieve(assetId);
      const signedPlayback = asset.playback_ids?.find((p) => p.policy === 'signed');
      if (asset.status === 'ready') {
        if (signedPlayback?.id) {
          playbackId = signedPlayback.id;
          status = 'READY';
          errorSummary = null;
          readyAt = lesson.videoReadyAt ?? new Date();
        } else {
          status = 'FAILED';
          errorSummary = 'Video is ready but missing a signed playback identifier';
        }
        if (typeof asset.duration === 'number' && asset.duration > 0) {
          durationSeconds = Math.round(asset.duration);
        }
      } else if (asset.status === 'errored') {
        status = 'FAILED';
        errorSummary = asset.errors?.messages?.[0]?.slice(0, 300) ?? 'Video processing failed';
      } else {
        status = 'PROCESSING';
      }
    }

    const now = new Date();
    const updated = await this.prisma.$transaction(async (tx) => {
      const next = await tx.lesson.update({
        where: { id: lesson.id },
        data: {
          muxAssetId: assetId,
          muxPlaybackId: playbackId,
          muxPlaybackPolicy: 'signed',
          durationSeconds,
          videoProcessingStatus: status,
          videoErrorSummary: errorSummary,
          videoReadyAt: readyAt,
          videoLastSyncedAt: now,
        },
      });
      await this.syncCourseDuration(tx, courseId);
      await this.audit.record(
        {
          actorUserId: actor.id,
          actorRole: actor.role,
          actionType: 'MUX_STATUS_REFRESH',
          targetResource: 'lesson',
          targetId: lesson.id,
          previousValues: { videoProcessingStatus: lesson.videoProcessingStatus, muxAssetId: lesson.muxAssetId },
          updatedValues: { videoProcessingStatus: status, muxAssetId: assetId, durationSeconds },
          result: 'SUCCESS',
          requestId,
        },
        tx,
      );
      return next;
    });

    return updated;
  }

  async archiveLessonVideo(
    actor: User,
    courseId: string,
    lessonId: string,
    deleteRemoteAsset: boolean,
    requestId: string,
  ) {
    const lesson = await this.prisma.lesson.findFirst({ where: { id: lessonId, courseId } });
    if (!lesson) throw new NotFoundException('Lesson not found');

    if (deleteRemoteAsset && lesson.muxAssetId) {
      const { client } = this.getClient({ requireEnabled: true });
      try {
        await client.video.assets.delete(lesson.muxAssetId);
      } catch {
        throw new ServiceUnavailableException('Failed to delete remote video file');
      }
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.lessonVideoHistory.create({
        data: {
          lessonId: lesson.id,
          muxUploadId: lesson.muxUploadId,
          muxAssetId: lesson.muxAssetId,
          muxPlaybackId: lesson.muxPlaybackId,
          playbackPolicy: lesson.muxPlaybackPolicy,
          processingStatus: lesson.videoProcessingStatus,
          durationSeconds: lesson.durationSeconds,
          action: 'ARCHIVED',
          actorUserId: actor.id,
        },
      });

      const next = await tx.lesson.update({
        where: { id: lesson.id },
        data: {
          muxPlaybackId: null,
          videoProcessingStatus: 'ARCHIVED',
          publicationStatus: 'DRAFT',
          videoLastSyncedAt: new Date(),
        },
      });

      await this.syncCourseDuration(tx, courseId);
      await this.audit.record(
        {
          actorUserId: actor.id,
          actorRole: actor.role,
          actionType: 'MUX_VIDEO_ARCHIVE',
          targetResource: 'lesson',
          targetId: lesson.id,
          previousValues: {
            muxAssetId: lesson.muxAssetId,
            videoProcessingStatus: lesson.videoProcessingStatus,
            publicationStatus: lesson.publicationStatus,
          },
          updatedValues: {
            videoProcessingStatus: 'ARCHIVED',
            publicationStatus: 'DRAFT',
            deleteRemoteAsset,
          },
          result: 'SUCCESS',
          requestId,
        },
        tx,
      );

      return next;
    });

    return updated;
  }

  async createSignedPlaybackAccess(playbackId: string, ttlSeconds = 900) {
    const { client } = this.getClient({ requireEnabled: true, requireSigning: true });
    const boundedTtl = Math.max(120, Math.min(3600, ttlSeconds));
    const token = await client.jwt.signPlaybackId(playbackId, {
      type: 'video',
      expiration: `${boundedTtl}s`,
    });
    const expiresAt = new Date(Date.now() + boundedTtl * 1000).toISOString();
    return {
      url: `https://stream.mux.com/${playbackId}.m3u8?token=${token}`,
      token,
      playbackId,
      expiresAt,
      ttlSeconds: boundedTtl,
      refreshAfterSeconds: Math.floor(boundedTtl * 0.7),
      provider: 'mux',
      policy: 'signed',
    };
  }

  async checkApiConnectivity(): Promise<{ reachable: boolean; detail: string }> {
    const inspection = this.getConfigInspection();
    if (!inspection.credentialsConfigured) {
      return { reachable: false, detail: 'Video streaming service is not configured.' };
    }
    try {
      const { client } = this.getClient({ requireEnabled: false });
      await client.video.assets.list({ limit: 1 });
      return { reachable: true, detail: 'Video streaming service responded cleanly.' };
    } catch {
      return { reachable: false, detail: 'Video streaming service connectivity check failed.' };
    }
  }

  async handleWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ) {
    const { client, webhookSecret } = this.getClient({
      requireEnabled: false,
      requireWebhook: true,
    });

    let event: {
      id?: string;
      type: string;
      created_at?: string;
      data: Record<string, unknown>;
    };
    try {
      event = await client.webhooks.unwrap(rawBody, headers, webhookSecret);
    } catch {
      throw new UnauthorizedException('Invalid video webhook signature');
    }

    const payloadHash = createHash('sha256').update(rawBody).digest('hex');
    const eventId = (typeof event.id === 'string' && event.id.trim()) || payloadHash;
    const eventCreatedAt =
      typeof event.created_at === 'string' && !isNaN(new Date(event.created_at).getTime())
        ? new Date(event.created_at)
        : null;
    const data = event.data ?? {};
    const muxObjectId = typeof data['id'] === 'string' ? data['id'] : null;

    return this.prisma.$transaction(async (tx) => {
      const duplicate = await tx.muxWebhookEvent.findFirst({
        where: { OR: [{ eventId }, { payloadHash }] },
      });
      if (duplicate) {
        return { received: true, duplicate: true, eventType: event.type };
      }

      let status: 'PROCESSED' | 'IGNORED' = 'PROCESSED';
      let errorSummary: string | null = null;
      const now = new Date();

      if (event.type === 'video.upload.asset_created') {
        const uploadId = typeof data['id'] === 'string' ? data['id'] : null;
        const assetId = typeof data['asset_id'] === 'string' ? data['asset_id'] : null;
        const lesson = uploadId
          ? await tx.lesson.findFirst({ where: { muxUploadId: uploadId } })
          : null;
        if (!lesson || !assetId) {
          status = 'IGNORED';
        } else {
          // Out-of-order guard: do not downgrade if asset.ready already arrived.
          const nextStatus: VideoProcessingStatus =
            lesson.videoProcessingStatus === 'READY' && lesson.muxAssetId === assetId
              ? 'READY'
              : 'PROCESSING';
          await tx.lesson.update({
            where: { id: lesson.id },
            data: {
              muxAssetId: assetId,
              videoProcessingStatus: nextStatus,
              videoUploadedAt: lesson.videoUploadedAt ?? now,
              videoLastSyncedAt: now,
            },
          });
        }
      } else if (event.type === 'video.upload.errored') {
        const uploadId = typeof data['id'] === 'string' ? data['id'] : null;
        const lesson = uploadId
          ? await tx.lesson.findFirst({ where: { muxUploadId: uploadId } })
          : null;
        if (!lesson) {
          status = 'IGNORED';
        } else if (lesson.videoProcessingStatus !== 'READY') {
          const errObj = data['error'] as { message?: string } | undefined;
          const msg = errObj?.message?.slice(0, 300) ?? 'Video upload failed';
          errorSummary = msg;
          await tx.lesson.update({
            where: { id: lesson.id },
            data: {
              videoProcessingStatus: 'FAILED',
              videoErrorSummary: msg,
              videoLastSyncedAt: now,
            },
          });
          await tx.systemOperationEvent.create({
            data: {
              category: 'INTEGRATION',
              operationName: 'MUX_UPLOAD_ERRORED',
              status: 'FAILED',
              sanitizedMessage: `Video upload failed for lesson ${lesson.id}`,
            },
          });
        } else {
          status = 'IGNORED';
        }
      } else if (event.type === 'video.asset.ready') {
        const assetId = typeof data['id'] === 'string' ? data['id'] : null;
        const passthrough = typeof data['passthrough'] === 'string' ? data['passthrough'] : null;
        const uploadId = typeof data['upload_id'] === 'string' ? data['upload_id'] : null;
        const lesson =
          (assetId ? await tx.lesson.findFirst({ where: { muxAssetId: assetId } }) : null) ??
          (uploadId ? await tx.lesson.findFirst({ where: { muxUploadId: uploadId } }) : null) ??
          (passthrough ? await tx.lesson.findUnique({ where: { id: passthrough } }) : null);

        if (!lesson || !assetId) {
          status = 'IGNORED';
        } else if (
          lesson.uploadRequestedAt &&
          eventCreatedAt &&
          eventCreatedAt.getTime() + 1000 < lesson.uploadRequestedAt.getTime()
        ) {
          // Out-of-order stale asset event superseded by a newer replacement upload.
          status = 'IGNORED';
        } else {
          const playbackIds = Array.isArray(data['playback_ids'])
            ? (data['playback_ids'] as Array<{ id?: string; policy?: string }>)
            : [];
          const signedPlayback = playbackIds.find((p) => p.policy === 'signed' && typeof p.id === 'string');
          const duration =
            typeof data['duration'] === 'number' && data['duration'] > 0
              ? Math.round(data['duration'])
              : lesson.durationSeconds;

          if (!signedPlayback?.id) {
            errorSummary = 'Asset ready event lacked a signed playback ID';
            await tx.lesson.update({
              where: { id: lesson.id },
              data: {
                muxAssetId: assetId,
                videoProcessingStatus: 'FAILED',
                videoErrorSummary: errorSummary,
                videoLastSyncedAt: now,
              },
            });
          } else {
            await tx.lesson.update({
              where: { id: lesson.id },
              data: {
                mediaProvider: 'mux',
                muxAssetId: assetId,
                muxPlaybackId: signedPlayback.id,
                muxPlaybackPolicy: 'signed',
                durationSeconds: duration,
                videoProcessingStatus: 'READY',
                videoErrorSummary: null,
                videoUploadedAt: lesson.videoUploadedAt ?? now,
                videoReadyAt: lesson.videoReadyAt ?? now,
                videoLastSyncedAt: now,
              },
            });
            await this.syncCourseDuration(tx, lesson.courseId);
          }
        }
      } else if (event.type === 'video.asset.errored') {
        const assetId = typeof data['id'] === 'string' ? data['id'] : null;
        const lesson = assetId
          ? await tx.lesson.findFirst({ where: { muxAssetId: assetId } })
          : null;
        if (!lesson) {
          status = 'IGNORED';
        } else {
          const errors = data['errors'] as { messages?: string[] } | undefined;
          const msg = errors?.messages?.[0]?.slice(0, 300) ?? 'Video processing error';
          errorSummary = msg;
          await tx.lesson.update({
            where: { id: lesson.id },
            data: {
              videoProcessingStatus: 'FAILED',
              videoErrorSummary: msg,
              videoLastSyncedAt: now,
            },
          });
          await tx.systemOperationEvent.create({
            data: {
              category: 'INTEGRATION',
              operationName: 'MUX_ASSET_ERRORED',
              status: 'FAILED',
              sanitizedMessage: `Video processing failed for lesson ${lesson.id}`,
            },
          });
        }
      } else if (event.type === 'video.asset.deleted') {
        const assetId = typeof data['id'] === 'string' ? data['id'] : null;
        const lesson = assetId
          ? await tx.lesson.findFirst({ where: { muxAssetId: assetId } })
          : null;
        if (!lesson) {
          status = 'IGNORED';
        } else {
          await tx.lessonVideoHistory.create({
            data: {
              lessonId: lesson.id,
              muxUploadId: lesson.muxUploadId,
              muxAssetId: lesson.muxAssetId,
              muxPlaybackId: lesson.muxPlaybackId,
              playbackPolicy: lesson.muxPlaybackPolicy,
              processingStatus: lesson.videoProcessingStatus,
              durationSeconds: lesson.durationSeconds,
              action: 'DELETED_REMOTE',
            },
          });
          await tx.lesson.update({
            where: { id: lesson.id },
            data: {
              muxPlaybackId: null,
              videoProcessingStatus: 'ARCHIVED',
              publicationStatus: 'DRAFT',
              videoLastSyncedAt: now,
            },
          });
        }
      } else {
        status = 'IGNORED';
      }

      await tx.muxWebhookEvent.create({
        data: {
          eventId,
          eventType: event.type,
          payloadHash,
          muxObjectId,
          eventCreatedAt,
          status,
          errorSummary,
          processedAt: now,
        },
      });

      return { received: true, duplicate: false, eventType: event.type, status };
    });
  }
}
