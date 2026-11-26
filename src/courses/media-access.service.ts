import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service.js';
import { LearningService } from './learning.service.js';

export abstract class MediaDeliveryProvider {
  abstract createAccess(reference: string | null): Promise<{ url: string; expiresAt: string }>;
}
@Injectable()
export class UnconfiguredMediaProvider extends MediaDeliveryProvider {
  async createAccess(_reference: string | null): Promise<never> {
    throw new ServiceUnavailableException('Video delivery is not configured');
  }
}
@Injectable()
export class MediaAccessService {
  constructor(private readonly db: PrismaService, private readonly learning: LearningService, private readonly provider: MediaDeliveryProvider) {}
  async access(userId: string, courseId: string, lessonId: string) {
    const lesson = await this.learning.accessibleLesson(this.db, userId, courseId, lessonId);
    return this.provider.createAccess(lesson.mediaReference);
  }
}
