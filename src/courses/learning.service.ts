import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import { formatPublicCourse, publicCourse, publishedCourse } from './course.select.js';
import type { PageQuery, PositionDto, VersionDto } from './course.dto.js';
import { summarizeProgress } from './progress-summary.js';

type Reader = Prisma.TransactionClient;
@Injectable()
export class LearningService {
  constructor(private readonly db: PrismaService) {}
  async requireAccess(tx: Reader, userId: string, courseId: string) {
    const course = await tx.course.findFirst({ where: { id: courseId, ...publishedCourse }, select: publicCourse });
    if (!course) throw new NotFoundException();
    const enrollment = await tx.enrollment.findUnique({ where: { userId_courseId: { userId, courseId } } });
    if (enrollment?.enrollmentStatus !== 'ACTIVE' || (enrollment.expiresAt && enrollment.expiresAt <= new Date())) throw new ForbiddenException();
    return { course, enrollment };
  }
  async enrollFree(userId: string, courseId: string) {
    return this.db.$transaction(async tx => {
      // Serialize same-account retries; price/publication read is server-authoritative.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`enroll:${userId}:${courseId}`}, 0))`;
      const course = await tx.course.findFirst({ where: { id: courseId, ...publishedCourse }, select: { id: true, priceMinor: true } });
      if (!course) throw new NotFoundException();
      const existing = await tx.enrollment.findUnique({ where: { userId_courseId: { userId, courseId } } });
      if (existing) {
        if (existing.enrollmentStatus !== 'ACTIVE') throw new ForbiddenException();
        return existing;
      }
      if (course.priceMinor !== 0) throw new ForbiddenException('Paid enrollment requires verified billing');
      return tx.enrollment.create({ data: { userId, courseId, accessSource: 'FREE' } });
    });
  }
  async enrollment(userId: string, courseId: string) { return (await this.requireAccess(this.db, userId, courseId)).enrollment; }
  async myCourses(userId: string, query: PageQuery) {
    return this.db.$transaction(async tx => {
      const where = { userId, enrollmentStatus: 'ACTIVE' as const, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }], course: publishedCourse };
      const entries = await tx.enrollment.findMany({ where, include: { course: { select: publicCourse } }, orderBy: [{ enrolledAt: 'desc' }, { id: 'asc' }], skip: (query.page - 1) * query.pageSize, take: query.pageSize });
      const courseIds = entries.map(e => e.courseId);
      const lessons = await tx.lesson.findMany({ where: { courseId: { in: courseIds }, publicationStatus: 'PUBLISHED' }, select: { id: true, title: true, courseId: true, displayOrder: true, durationSeconds: true } });
      const progress = await tx.lessonProgress.findMany({ where: { userId, lesson: { courseId: { in: courseIds }, publicationStatus: 'PUBLISHED' } } });
      return { items: entries.map(e => ({ enrollment: { id: e.id, accessSource: e.accessSource, enrolledAt: e.enrolledAt }, course: formatPublicCourse(e.course), progress: summarizeProgress(lessons.filter(l => l.courseId === e.courseId), progress) })), total: await tx.enrollment.count({ where }), page: query.page, pageSize: query.pageSize };
    }, { isolationLevel: 'RepeatableRead' });
  }
  async courseProgress(userId: string, courseId: string) {
    return this.db.$transaction(async tx => {
      await this.requireAccess(tx, userId, courseId);
      const lessons = await tx.lesson.findMany({ where: { courseId, publicationStatus: 'PUBLISHED' }, select: { id: true, title: true, displayOrder: true, durationSeconds: true } });
      const records = await tx.lessonProgress.findMany({ where: { userId, lesson: { courseId, publicationStatus: 'PUBLISHED' } } });
      return { courseId, ...summarizeProgress(lessons, records) };
    }, { isolationLevel: 'RepeatableRead' });
  }
  async accessibleLesson(tx: Reader, userId: string, courseId: string, lessonId: string) {
    await this.requireAccess(tx, userId, courseId);
    const lesson = await tx.lesson.findFirst({ where: { id: lessonId, courseId, publicationStatus: 'PUBLISHED' } });
    if (!lesson) throw new NotFoundException();
    return lesson;
  }
  async position(userId: string, courseId: string, lessonId: string) {
    return this.db.$transaction(async tx => {
      await this.accessibleLesson(tx, userId, courseId, lessonId);
      return await tx.lessonProgress.findUnique({ where: { userId_lessonId: { userId, lessonId } } }) ?? { lessonId, lastPositionSeconds: 0, completionStatus: 'IN_PROGRESS', completedAt: null, version: 0, updatedAt: null };
    }, { isolationLevel: 'RepeatableRead' });
  }
  async saveProgress(userId: string, courseId: string, lessonId: string, dto: PositionDto | VersionDto, complete: boolean) {
    return this.db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`progress:${userId}:${lessonId}`}, 0))`;
      const lesson = await this.accessibleLesson(tx, userId, courseId, lessonId);
      const existing = await tx.lessonProgress.findUnique({ where: { userId_lessonId: { userId, lessonId } } });
      const position = 'positionSeconds' in dto ? dto.positionSeconds : existing?.lastPositionSeconds ?? 0;
      if (!Number.isInteger(position) || position < 0 || position > lesson.durationSeconds) throw new BadRequestException();
      if (existing && ((complete && existing.completionStatus === 'COMPLETED') || (!complete && position === existing.lastPositionSeconds))) return existing;
      if ((existing?.version ?? 0) !== dto.expectedVersion) throw new ConflictException('Progress version conflict; reload before saving');
      const completion = complete ? { completionStatus: 'COMPLETED' as const, completedAt: new Date() } : {};
      return tx.lessonProgress.upsert({ where: { userId_lessonId: { userId, lessonId } }, create: { userId, lessonId, lastPositionSeconds: position, ...completion }, update: { lastPositionSeconds: position, version: { increment: 1 }, ...completion } });
    });
  }
}

/** Internal-only boundary. No public endpoint or client-supplied verified flag. */
export abstract class TrustedEnrollmentService {
  abstract grantVerifiedPurchase(serverVerifiedOrderId: string): Promise<void>;
}
@Injectable()
export class DisabledPaidEnrollmentService extends TrustedEnrollmentService {
  async grantVerifiedPurchase(_serverVerifiedOrderId: string): Promise<void> {
    throw new ServiceUnavailableException('Verified billing is not configured');
  }
}
