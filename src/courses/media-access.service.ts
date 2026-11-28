import { HttpException, HttpStatus, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service.js';
import { LearningService } from './learning.service.js';
import { MuxService } from '../mux/mux.service.js';

export interface PlaybackAccessResult {
  url: string;
  expiresAt: string;
  ttlSeconds?: number;
  refreshAfterSeconds?: number;
  provider?: string;
  policy?: string;
  playbackId?: string;
}

export abstract class MediaDeliveryProvider {
  abstract createAccess(reference: string | null): Promise<PlaybackAccessResult>;
}

@Injectable()
export class UnconfiguredMediaProvider extends MediaDeliveryProvider {
  async createAccess(_reference: string | null): Promise<never> {
    throw new ServiceUnavailableException('Video delivery is not configured');
  }
}

@Injectable()
export class MuxMediaDeliveryProvider extends MediaDeliveryProvider {
  constructor(private readonly mux: MuxService) {
    super();
  }

  async createAccess(reference: string | null): Promise<PlaybackAccessResult> {
    if (!reference) {
      throw new ServiceUnavailableException('Video asset is not ready for playback');
    }
    return this.mux.createSignedPlaybackAccess(reference, 900);
  }
}

@Injectable()
export class MediaAccessService {
  private readonly tokenBuckets = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly db: PrismaService,
    private readonly learning: LearningService,
    private readonly provider: MediaDeliveryProvider,
  ) {}

  private enforceUserTokenRateLimit(userId: string): void {
    const now = Date.now();
    if (this.tokenBuckets.size > 5000) {
      for (const [k, v] of this.tokenBuckets.entries()) {
        if (v.resetAt <= now) this.tokenBuckets.delete(k);
      }
    }
    const current = this.tokenBuckets.get(userId);
    if (!current || current.resetAt <= now) {
      this.tokenBuckets.set(userId, { count: 1, resetAt: now + 60_000 });
      return;
    }
    if (current.count >= 30) {
      throw new HttpException('Too many playback token requests', HttpStatus.TOO_MANY_REQUESTS);
    }
    current.count += 1;
  }

  async access(userId: string, courseId: string, lessonId: string): Promise<PlaybackAccessResult> {
    this.enforceUserTokenRateLimit(userId);
    const lesson = await this.learning.accessibleLesson(this.db, userId, courseId, lessonId);

    // Protected course videos must use signed playback policy and a ready Mux asset.
    if (lesson.mediaProvider === 'mux' || lesson.muxAssetId || lesson.muxPlaybackId) {
      if (
        lesson.videoProcessingStatus !== 'READY' ||
        !lesson.muxPlaybackId ||
        lesson.muxPlaybackPolicy !== 'signed'
      ) {
        throw new ServiceUnavailableException('Video is not ready for secure signed playback');
      }
      return this.provider.createAccess(lesson.muxPlaybackId);
    }

    return this.provider.createAccess(lesson.mediaReference);
  }

  async adminPreview(courseId: string, lessonId: string): Promise<PlaybackAccessResult> {
    const lesson = await this.db.lesson.findFirst({ where: { id: lessonId, courseId } });
    if (!lesson) throw new NotFoundException('Lesson not found');
    if (
      lesson.videoProcessingStatus !== 'READY' ||
      !lesson.muxPlaybackId ||
      lesson.muxPlaybackPolicy !== 'signed'
    ) {
      throw new ServiceUnavailableException('Video is not ready for preview');
    }
    return this.provider.createAccess(lesson.muxPlaybackId);
  }
}
