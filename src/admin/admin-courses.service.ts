import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import type { Prisma, User } from '../generated/prisma/client.js';
import { PrismaService } from '../database/prisma.service.js';
import { maskEmail, maskPhone } from '../auth/permissions.js';
import {
  defaultMediaStorageProvider,
  normalizeOptionalHttpsUrl,
} from '../common/media-storage.js';
import { MuxService } from '../mux/mux.service.js';
import { MediaAccessService } from '../courses/media-access.service.js';
import { NotificationHooksService } from '../notifications/notification-hooks.service.js';
import { AuditService } from './audit.service.js';
import type {
  AdminCoursesQueryDto,
  AdminGrantEnrollmentDto,
  AdminPageQueryDto,
  AdminUpdateEnrollmentStatusDto,
  ArchiveLessonVideoDto,
  CreateCategoryDto,
  CreateCourseDto,
  CreateCourseModuleDto,
  CreateLessonDto,
  CreateMuxUploadDto,
  ReorderLessonsDto,
  UpdateCategoryDto,
  UpdateCourseDto,
  UpdateCourseModuleDto,
  UpdateLessonDto,
  UpdatePublicationDto,
} from './admin.dto.js';

@Injectable()
export class AdminCoursesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly mux: MuxService,
    private readonly mediaAccess: MediaAccessService,
    @Optional() private readonly notifications?: NotificationHooksService,
  ) {}

  async listCategories(query: AdminPageQueryDto) {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 50;
    const [items, total] = await Promise.all([
      this.prisma.category.findMany({
        orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: { _count: { select: { courses: true } } },
      }),
      this.prisma.category.count(),
    ]);
    return { items, total, page, pageSize };
  }

  async createCategory(actor: User, dto: CreateCategoryDto, requestId: string) {
    const existing = await this.prisma.category.findUnique({ where: { slug: dto.slug } });
    if (existing) throw new ConflictException('Category slug already exists');

    const created = await this.prisma.category.create({
      data: {
        name: dto.name.trim(),
        slug: dto.slug.trim(),
        description: dto.description.trim(),
        displayOrder: dto.displayOrder ?? 0,
        isActive: dto.isActive ?? true,
      },
    });
    await this.audit.record({
      actorUserId: actor.id,
      actorRole: actor.role,
      actionType: 'CATEGORY_CREATE',
      targetResource: 'category',
      targetId: created.id,
      updatedValues: { name: created.name, slug: created.slug, isActive: created.isActive },
      result: 'SUCCESS',
      requestId,
    });
    return created;
  }

  async updateCategory(actor: User, id: string, dto: UpdateCategoryDto, requestId: string) {
    const existing = await this.prisma.category.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Category not found');

    const updated = await this.prisma.category.update({
      where: { id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
        ...(dto.description !== undefined ? { description: dto.description.trim() } : {}),
        ...(dto.displayOrder !== undefined ? { displayOrder: dto.displayOrder } : {}),
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
      },
    });

    await this.audit.record({
      actorUserId: actor.id,
      actorRole: actor.role,
      actionType: 'CATEGORY_UPDATE',
      targetResource: 'category',
      targetId: id,
      previousValues: { name: existing.name, isActive: existing.isActive, displayOrder: existing.displayOrder },
      updatedValues: { name: updated.name, isActive: updated.isActive, displayOrder: updated.displayOrder },
      result: 'SUCCESS',
      requestId,
    });
    return updated;
  }

  async listCourses(query: AdminCoursesQueryDto) {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 20;
    const where: Prisma.CourseWhereInput = {
      ...(query.categoryId ? { categoryId: query.categoryId } : {}),
      ...(query.publicationStatus ? { publicationStatus: query.publicationStatus } : {}),
      ...(query.visibility ? { visibility: query.visibility } : {}),
      ...(query.search
        ? {
            OR: [
              { title: { contains: query.search, mode: 'insensitive' } },
              { shortDescription: { contains: query.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const [items, total] = await Promise.all([
      this.prisma.course.findMany({
        where,
        orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: {
          category: { select: { id: true, name: true, isActive: true } },
          _count: {
            select: {
              lessons: true,
              modules: true,
              enrollments: {
                where: {
                  enrollmentStatus: 'ACTIVE',
                  OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
                },
              },
            },
          },
        },
      }),
      this.prisma.course.count({ where }),
    ]);

    return {
      items: items.map((c) => this.formatAdminCourse(c)),
      total,
      page,
      pageSize,
    };
  }

  private normalizeOutcomes(outcomes?: string[], benefits?: string[]): string[] | undefined {
    const raw = outcomes ?? benefits;
    if (raw === undefined) return undefined;
    return raw.map((s) => s.trim()).filter((s) => s.length > 0).slice(0, 25);
  }

  private validatePricingAndValidity(
    priceMinor: number,
    originalPriceMinor: number | null | undefined,
    validityDays: number | null | undefined,
  ): void {
    if (priceMinor < 0) {
      throw new BadRequestException('priceMinor must be non-negative');
    }
    if (originalPriceMinor !== null && originalPriceMinor !== undefined) {
      if (originalPriceMinor < 0) {
        throw new BadRequestException('originalPriceMinor must be non-negative');
      }
      if (originalPriceMinor < priceMinor) {
        throw new BadRequestException('originalPriceMinor cannot be less than priceMinor');
      }
    }
    if (validityDays !== null && validityDays !== undefined) {
      if (!Number.isInteger(validityDays) || validityDays < 1 || validityDays > 36500) {
        throw new BadRequestException('validityDays must be between 1 and 36500');
      }
    }
  }

  private formatAdminCourse<
    T extends { thumbnailReference: string | null; outcomes?: string[] },
  >(course: T) {
    const outcomes = Array.isArray(course.outcomes) ? course.outcomes : [];
    return {
      ...course,
      thumbnailUrl: defaultMediaStorageProvider.resolvePublicUrl(course.thumbnailReference),
      outcomes,
      benefits: outcomes,
    };
  }

  private formatAdminLesson<
    T extends { thumbnailReference?: string | null; durationSeconds: number },
  >(lesson: T) {
    return {
      ...lesson,
      thumbnailReference: lesson.thumbnailReference ?? null,
      thumbnailUrl: defaultMediaStorageProvider.resolvePublicUrl(lesson.thumbnailReference),
      duration: lesson.durationSeconds,
    };
  }

  async getCourseDetail(courseId: string) {
    const course = await this.prisma.course.findUnique({
      where: { id: courseId },
      include: {
        category: { select: { id: true, name: true, slug: true, isActive: true } },
        modules: { orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }] },
        lessons: {
          orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            courseId: true,
            moduleId: true,
            title: true,
            description: true,
            displayOrder: true,
            durationSeconds: true,
            thumbnailReference: true,
            isPreview: true,
            publicationStatus: true,
            mediaProvider: true,
            muxUploadId: true,
            muxAssetId: true,
            muxPlaybackId: true,
            muxPlaybackPolicy: true,
            videoTitle: true,
            videoDescription: true,
            videoProcessingStatus: true,
            videoErrorSummary: true,
            uploadRequestedAt: true,
            videoUploadedAt: true,
            videoReadyAt: true,
            videoLastSyncedAt: true,
            createdAt: true,
            updatedAt: true,
            videoHistory: {
              orderBy: { createdAt: 'desc' },
              take: 10,
            },
          },
        },
        _count: {
          select: {
            enrollments: {
              where: {
                enrollmentStatus: 'ACTIVE',
                OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
              },
            },
          },
        },
      },
    });
    if (!course) throw new NotFoundException('Course not found');
    return {
      ...this.formatAdminCourse(course),
      lessons: course.lessons.map((l) => this.formatAdminLesson(l)),
    };
  }

  async createCourse(actor: User, dto: CreateCourseDto, requestId: string) {
    const [category, existingSlug] = await Promise.all([
      this.prisma.category.findUnique({ where: { id: dto.categoryId } }),
      this.prisma.course.findUnique({ where: { slug: dto.slug } }),
    ]);
    if (!category) throw new NotFoundException('Category not found');
    if (existingSlug) throw new ConflictException('Course slug already exists');

    this.validatePricingAndValidity(dto.priceMinor, dto.originalPriceMinor, dto.validityDays);
    const thumbnailReference = normalizeOptionalHttpsUrl(
      dto.thumbnailReference ?? dto.thumbnailUrl,
      'thumbnailReference',
    );
    const outcomes = this.normalizeOutcomes(dto.outcomes, dto.benefits) ?? [];

    const created = await this.prisma.$transaction(async (tx) => {
      const created = await tx.course.create({
        data: {
          categoryId: dto.categoryId,
          title: dto.title.trim(),
          slug: dto.slug.trim(),
          shortDescription: dto.shortDescription.trim(),
          fullDescription: dto.fullDescription.trim(),
          thumbnailReference,
          instructorName: dto.instructorName.trim(),
          priceMinor: dto.priceMinor,
          originalPriceMinor: dto.originalPriceMinor ?? null,
          currency: dto.currency ?? 'INR',
          validityLabel: dto.validityLabel?.trim() || null,
          validityDays: dto.validityDays ?? null,
          deliveryLabel: dto.deliveryLabel?.trim() || null,
          deliveryMode: dto.deliveryMode ?? null,
          difficultyLevel: dto.difficultyLevel ?? 'BEGINNER',
          durationSeconds: 0,
          publicationStatus: 'DRAFT',
          visibility: dto.visibility ?? 'PUBLIC',
          isFeatured: dto.isFeatured ?? false,
          isNew: dto.isNew ?? false,
          outcomes,
        },
      });

      await this.audit.record({
        actorUserId: actor.id,
        actorRole: actor.role,
        actionType: 'COURSE_CREATE',
        targetResource: 'course',
        targetId: created.id,
        updatedValues: {
          title: created.title,
          slug: created.slug,
          priceMinor: created.priceMinor,
          originalPriceMinor: created.originalPriceMinor,
          validityDays: created.validityDays,
          deliveryMode: created.deliveryMode,
          isNew: created.isNew,
          publicationStatus: created.publicationStatus,
        },
        result: 'SUCCESS',
        requestId,
      }, tx);
      return created;
    });
    return this.formatAdminCourse(created);
  }

  async updateCourse(actor: User, courseId: string, dto: UpdateCourseDto, requestId: string) {
    const existing = await this.prisma.course.findUnique({ where: { id: courseId } });
    if (!existing) throw new NotFoundException('Course not found');
    if (dto.categoryId) {
      const cat = await this.prisma.category.findUnique({ where: { id: dto.categoryId } });
      if (!cat) throw new NotFoundException('Category not found');
    }

    const effectivePriceMinor = dto.priceMinor ?? existing.priceMinor;
    const effectiveOriginalPrice =
      dto.originalPriceMinor !== undefined ? dto.originalPriceMinor : existing.originalPriceMinor;
    const effectiveValidityDays =
      dto.validityDays !== undefined ? dto.validityDays : existing.validityDays;
    this.validatePricingAndValidity(effectivePriceMinor, effectiveOriginalPrice, effectiveValidityDays);

    const rawThumb = dto.thumbnailReference !== undefined ? dto.thumbnailReference : dto.thumbnailUrl;
    const thumbnailUpdate =
      rawThumb !== undefined
        ? { thumbnailReference: normalizeOptionalHttpsUrl(rawThumb, 'thumbnailReference') }
        : {};
    const outcomesUpdate = this.normalizeOutcomes(dto.outcomes, dto.benefits);

    const updated = await this.prisma.course.update({
      where: { id: courseId },
      data: {
        ...(dto.categoryId !== undefined ? { categoryId: dto.categoryId } : {}),
        ...(dto.title !== undefined ? { title: dto.title.trim() } : {}),
        ...(dto.shortDescription !== undefined ? { shortDescription: dto.shortDescription.trim() } : {}),
        ...(dto.fullDescription !== undefined ? { fullDescription: dto.fullDescription.trim() } : {}),
        ...thumbnailUpdate,
        ...(dto.instructorName !== undefined ? { instructorName: dto.instructorName.trim() } : {}),
        ...(dto.priceMinor !== undefined ? { priceMinor: dto.priceMinor } : {}),
        ...(dto.originalPriceMinor !== undefined ? { originalPriceMinor: dto.originalPriceMinor } : {}),
        ...(dto.currency !== undefined ? { currency: dto.currency } : {}),
        ...(dto.validityLabel !== undefined ? { validityLabel: dto.validityLabel?.trim() || null } : {}),
        ...(dto.validityDays !== undefined ? { validityDays: dto.validityDays } : {}),
        ...(dto.deliveryLabel !== undefined ? { deliveryLabel: dto.deliveryLabel?.trim() || null } : {}),
        ...(dto.deliveryMode !== undefined ? { deliveryMode: dto.deliveryMode } : {}),
        ...(dto.difficultyLevel !== undefined ? { difficultyLevel: dto.difficultyLevel } : {}),
        ...(dto.visibility !== undefined ? { visibility: dto.visibility } : {}),
        ...(dto.isFeatured !== undefined ? { isFeatured: dto.isFeatured } : {}),
        ...(dto.isNew !== undefined ? { isNew: dto.isNew } : {}),
        ...(outcomesUpdate !== undefined ? { outcomes: outcomesUpdate } : {}),
      },
    });

    await this.audit.record({
      actorUserId: actor.id,
      actorRole: actor.role,
      actionType: 'COURSE_UPDATE',
      targetResource: 'course',
      targetId: courseId,
      previousValues: {
        title: existing.title,
        priceMinor: existing.priceMinor,
        originalPriceMinor: existing.originalPriceMinor,
        validityDays: existing.validityDays,
        deliveryMode: existing.deliveryMode,
        visibility: existing.visibility,
        isFeatured: existing.isFeatured,
        isNew: existing.isNew,
      },
      updatedValues: {
        title: updated.title,
        priceMinor: updated.priceMinor,
        originalPriceMinor: updated.originalPriceMinor,
        validityDays: updated.validityDays,
        deliveryMode: updated.deliveryMode,
        visibility: updated.visibility,
        isFeatured: updated.isFeatured,
        isNew: updated.isNew,
      },
      result: 'SUCCESS',
      requestId,
    });
    return this.formatAdminCourse(updated);
  }

  async setCoursePublication(
    actor: User,
    courseId: string,
    dto: UpdatePublicationDto,
    requestId: string,
  ) {
    const existing = await this.prisma.course.findUnique({
      where: { id: courseId },
      include: { category: { select: { isActive: true } } },
    });
    if (!existing) throw new NotFoundException('Course not found');
    if (existing.publicationStatus === 'ARCHIVED' && dto.publicationStatus === 'PUBLISHED') {
      throw new BadRequestException('Archived courses must be restored to DRAFT before publishing');
    }
    if (dto.publicationStatus === 'PUBLISHED' && !existing.category.isActive) {
      throw new BadRequestException('Cannot publish a course whose category is inactive');
    }

    const updated = await this.prisma.course.update({
      where: { id: courseId },
      data: { publicationStatus: dto.publicationStatus },
    });

    if (existing.publicationStatus !== 'PUBLISHED' && updated.publicationStatus === 'PUBLISHED') {
      await this.notifications?.prepareCoursePublished({
        id: updated.id,
        title: updated.title,
      });
    }

    await this.audit.record({
      actorUserId: actor.id,
      actorRole: actor.role,
      actionType: dto.publicationStatus === 'PUBLISHED' ? 'COURSE_PUBLISH' : 'COURSE_UNPUBLISH',
      targetResource: 'course',
      targetId: courseId,
      previousValues: { publicationStatus: existing.publicationStatus },
      updatedValues: { publicationStatus: updated.publicationStatus },
      result: 'SUCCESS',
      requestId,
    });
    return updated;
  }

  async archiveCourse(actor: User, courseId: string, requestId: string) {
    const existing = await this.prisma.course.findUnique({ where: { id: courseId } });
    if (!existing) throw new NotFoundException('Course not found');

    const updated = await this.prisma.course.update({
      where: { id: courseId },
      data: { publicationStatus: 'ARCHIVED' },
    });
    await this.audit.record({
      actorUserId: actor.id,
      actorRole: actor.role,
      actionType: 'COURSE_ARCHIVE',
      targetResource: 'course',
      targetId: courseId,
      previousValues: { publicationStatus: existing.publicationStatus },
      updatedValues: { publicationStatus: 'ARCHIVED' },
      result: 'SUCCESS',
      requestId,
    });
    return updated;
  }

  async createModule(actor: User, courseId: string, dto: CreateCourseModuleDto, requestId: string) {
    const course = await this.prisma.course.findUnique({ where: { id: courseId } });
    if (!course) throw new NotFoundException('Course not found');

    const count = await this.prisma.courseModule.count({ where: { courseId } });
    const created = await this.prisma.courseModule.create({
      data: {
        courseId,
        title: dto.title.trim(),
        description: dto.description?.trim() || null,
        displayOrder: dto.displayOrder ?? count,
      },
    });
    await this.audit.record({
      actorUserId: actor.id,
      actorRole: actor.role,
      actionType: 'COURSE_MODULE_CREATE',
      targetResource: 'course_module',
      targetId: created.id,
      updatedValues: { courseId, title: created.title },
      result: 'SUCCESS',
      requestId,
    });
    return created;
  }

  async updateModule(
    actor: User,
    courseId: string,
    moduleId: string,
    dto: UpdateCourseModuleDto,
    requestId: string,
  ) {
    const existing = await this.prisma.courseModule.findFirst({ where: { id: moduleId, courseId } });
    if (!existing) throw new NotFoundException('Course module not found');

    const updated = await this.prisma.courseModule.update({
      where: { id: moduleId },
      data: {
        ...(dto.title !== undefined ? { title: dto.title.trim() } : {}),
        ...(dto.description !== undefined ? { description: dto.description?.trim() || null } : {}),
        ...(dto.displayOrder !== undefined ? { displayOrder: dto.displayOrder } : {}),
      },
    });
    await this.audit.record({
      actorUserId: actor.id,
      actorRole: actor.role,
      actionType: 'COURSE_MODULE_UPDATE',
      targetResource: 'course_module',
      targetId: moduleId,
      previousValues: { title: existing.title, displayOrder: existing.displayOrder },
      updatedValues: { title: updated.title, displayOrder: updated.displayOrder },
      result: 'SUCCESS',
      requestId,
    });
    return updated;
  }

  async deleteModule(actor: User, courseId: string, moduleId: string, requestId: string) {
    const existing = await this.prisma.courseModule.findFirst({ where: { id: moduleId, courseId } });
    if (!existing) throw new NotFoundException('Course module not found');

    await this.prisma.courseModule.delete({ where: { id: moduleId } });
    await this.audit.record({
      actorUserId: actor.id,
      actorRole: actor.role,
      actionType: 'COURSE_MODULE_DELETE',
      targetResource: 'course_module',
      targetId: moduleId,
      previousValues: { courseId, title: existing.title },
      result: 'SUCCESS',
      requestId,
    });
    return { deleted: true };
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

  async createLesson(actor: User, courseId: string, dto: CreateLessonDto, requestId: string) {
    if (dto.publicationStatus === 'PUBLISHED') {
      throw new BadRequestException('Lessons cannot be published before their video asset is READY');
    }
    const thumbnailReference = normalizeOptionalHttpsUrl(
      dto.thumbnailReference ?? dto.thumbnailUrl,
      'lesson.thumbnailReference',
    );
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`course-lessons:${courseId}`}, 0))`;
      const course = await tx.course.findUnique({ where: { id: courseId } });
      if (!course) throw new NotFoundException('Course not found');

      if (dto.moduleId) {
        const mod = await tx.courseModule.findFirst({ where: { id: dto.moduleId, courseId } });
        if (!mod) throw new NotFoundException('Module does not belong to this course');
      }

      const maxOrder = await tx.lesson.findFirst({
        where: { courseId },
        orderBy: { displayOrder: 'desc' },
        select: { displayOrder: true },
      });

      const created = await tx.lesson.create({
        data: {
          courseId,
          moduleId: dto.moduleId ?? null,
          title: dto.title.trim(),
          description: dto.description.trim(),
          displayOrder: (maxOrder?.displayOrder ?? -1) + 1,
          durationSeconds: dto.durationSeconds,
          thumbnailReference,
          isPreview: dto.isPreview ?? false,
          publicationStatus: dto.publicationStatus ?? 'DRAFT',
        },
      });

      await this.syncCourseDuration(tx, courseId);
      await this.audit.record(
        {
          actorUserId: actor.id,
          actorRole: actor.role,
          actionType: 'LESSON_CREATE',
          targetResource: 'lesson',
          targetId: created.id,
          updatedValues: { courseId, title: created.title, publicationStatus: created.publicationStatus },
          result: 'SUCCESS',
          requestId,
        },
        tx,
      );
      return this.formatAdminLesson(created);
    });
  }

  async updateLesson(
    actor: User,
    courseId: string,
    lessonId: string,
    dto: UpdateLessonDto,
    requestId: string,
  ) {
    const rawThumb = dto.thumbnailReference !== undefined ? dto.thumbnailReference : dto.thumbnailUrl;
    const thumbnailUpdate =
      rawThumb !== undefined
        ? { thumbnailReference: normalizeOptionalHttpsUrl(rawThumb, 'lesson.thumbnailReference') }
        : {};

    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.lesson.findFirst({ where: { id: lessonId, courseId } });
      if (!existing) throw new NotFoundException('Lesson not found');

      if (dto.moduleId) {
        const mod = await tx.courseModule.findFirst({ where: { id: dto.moduleId, courseId } });
        if (!mod) throw new NotFoundException('Module does not belong to this course');
      }

      if (
        dto.publicationStatus === 'PUBLISHED' &&
        (existing.videoProcessingStatus !== 'READY' || !existing.muxPlaybackId)
      ) {
        throw new BadRequestException('Lesson can only be published after its Mux video is READY');
      }

      const updated = await tx.lesson.update({
        where: { id: lessonId },
        data: {
          ...(dto.moduleId !== undefined ? { moduleId: dto.moduleId } : {}),
          ...(dto.title !== undefined ? { title: dto.title.trim() } : {}),
          ...(dto.description !== undefined ? { description: dto.description.trim() } : {}),
          ...(dto.durationSeconds !== undefined ? { durationSeconds: dto.durationSeconds } : {}),
          ...thumbnailUpdate,
          ...(dto.isPreview !== undefined ? { isPreview: dto.isPreview } : {}),
          ...(dto.publicationStatus !== undefined ? { publicationStatus: dto.publicationStatus } : {}),
          ...(dto.videoTitle !== undefined ? { videoTitle: dto.videoTitle?.trim() || null } : {}),
          ...(dto.videoDescription !== undefined
            ? { videoDescription: dto.videoDescription?.trim() || null }
            : {}),
        },
      });

      await this.syncCourseDuration(tx, courseId);
      if (existing.publicationStatus !== 'PUBLISHED' && updated.publicationStatus === 'PUBLISHED') {
        const course = await tx.course.findUnique({
          where: { id: courseId },
          select: { id: true, title: true, publicationStatus: true },
        });
        if (course && course.publicationStatus === 'PUBLISHED') {
          await this.notifications?.prepareCourseLessonPublished(
            { id: course.id, title: course.title },
            { id: updated.id, title: updated.title },
            tx,
          );
        }
      }
      await this.audit.record(
        {
          actorUserId: actor.id,
          actorRole: actor.role,
          actionType: 'LESSON_UPDATE',
          targetResource: 'lesson',
          targetId: lessonId,
          previousValues: {
            title: existing.title,
            durationSeconds: existing.durationSeconds,
            publicationStatus: existing.publicationStatus,
          },
          updatedValues: {
            title: updated.title,
            durationSeconds: updated.durationSeconds,
            publicationStatus: updated.publicationStatus,
          },
          result: 'SUCCESS',
          requestId,
        },
        tx,
      );
      return this.formatAdminLesson(updated);
    });
  }

  async reorderLessons(
    actor: User,
    courseId: string,
    dto: ReorderLessonsDto,
    requestId: string,
  ) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`course-lessons:${courseId}`}, 0))`;
      const lessons = await tx.lesson.findMany({
        where: { courseId },
        orderBy: { displayOrder: 'asc' },
        select: { id: true, displayOrder: true },
      });
      if (!lessons.length) throw new NotFoundException('Course has no lessons');

      const existingIds = new Set(lessons.map((l) => l.id));
      const uniqueInput = new Set(dto.lessonIds);
      if (
        uniqueInput.size !== dto.lessonIds.length ||
        dto.lessonIds.length !== existingIds.size ||
        dto.lessonIds.some((id) => !existingIds.has(id))
      ) {
        throw new BadRequestException('lessonIds must list every lesson in the course exactly once');
      }

      // Two-phase non-negative shift prevents colliding on UNIQUE(course_id, display_order)
      // while obeying CHECK(display_order >= 0).
      for (const lesson of lessons) {
        await tx.lesson.update({
          where: { id: lesson.id },
          data: { displayOrder: lesson.displayOrder + 1_000_000 },
        });
      }
      for (let i = 0; i < dto.lessonIds.length; i++) {
        await tx.lesson.update({
          where: { id: dto.lessonIds[i]! },
          data: { displayOrder: i },
        });
      }

      await this.audit.record(
        {
          actorUserId: actor.id,
          actorRole: actor.role,
          actionType: 'LESSONS_REORDER',
          targetResource: 'course',
          targetId: courseId,
          previousValues: { order: lessons.map((l) => l.id) },
          updatedValues: { order: dto.lessonIds },
          result: 'SUCCESS',
          requestId,
        },
        tx,
      );

      return tx.lesson.findMany({
        where: { courseId },
        orderBy: { displayOrder: 'asc' },
        select: { id: true, title: true, displayOrder: true, moduleId: true, publicationStatus: true },
      });
    });
  }

  async prepareMuxUpload(
    actor: User,
    courseId: string,
    lessonId: string,
    dto: CreateMuxUploadDto,
    requestId: string,
  ) {
    return this.mux.createDirectUpload(actor, courseId, lessonId, dto, requestId);
  }

  async cancelMuxUpload(actor: User, courseId: string, lessonId: string, requestId: string) {
    return this.mux.cancelDirectUpload(actor, courseId, lessonId, requestId);
  }

  async refreshMuxStatus(actor: User, courseId: string, lessonId: string, requestId: string) {
    return this.mux.refreshLessonVideoStatus(actor, courseId, lessonId, requestId);
  }

  async archiveMuxVideo(
    actor: User,
    courseId: string,
    lessonId: string,
    dto: ArchiveLessonVideoDto,
    requestId: string,
  ) {
    return this.mux.archiveLessonVideo(
      actor,
      courseId,
      lessonId,
      dto.deleteRemoteAsset === true,
      requestId,
    );
  }

  async previewMuxMedia(courseId: string, lessonId: string) {
    return this.mediaAccess.adminPreview(courseId, lessonId);
  }

  async publishLesson(actor: User, courseId: string, lessonId: string, requestId: string) {
    return this.updateLesson(
      actor,
      courseId,
      lessonId,
      { publicationStatus: 'PUBLISHED' },
      requestId,
    );
  }

  async listCourseEnrollments(courseId: string, query: AdminPageQueryDto) {
    const course = await this.prisma.course.findUnique({ where: { id: courseId }, select: { id: true } });
    if (!course) throw new NotFoundException('Course not found');

    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 20;
    const [items, total] = await Promise.all([
      this.prisma.enrollment.findMany({
        where: { courseId },
        orderBy: [{ enrolledAt: 'desc' }, { id: 'asc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: {
          user: {
            select: {
              id: true,
              phone: true,
              status: true,
              profile: { select: { name: true, email: true } },
            },
          },
        },
      }),
      this.prisma.enrollment.count({ where: { courseId } }),
    ]);

    return {
      items: items.map((e) => ({
        id: e.id,
        enrollmentStatus: e.enrollmentStatus,
        accessSource: e.accessSource,
        enrolledAt: e.enrolledAt,
        student: {
          id: e.user.id,
          name: e.user.profile?.name ?? 'Guest',
          phoneMasked: maskPhone(e.user.phone),
          emailMasked: maskEmail(e.user.profile?.email),
          status: e.user.status,
        },
      })),
      total,
      page,
      pageSize,
    };
  }

  async grantCourseEnrollment(
    actor: User,
    courseId: string,
    dto: AdminGrantEnrollmentDto,
    requestId: string,
  ) {
    const [course, targetUser] = await Promise.all([
      this.prisma.course.findUnique({ where: { id: courseId }, select: { id: true, title: true } }),
      this.prisma.user.findUnique({
        where: { id: dto.userId },
        select: { id: true, status: true, phone: true, profile: { select: { name: true } } },
      }),
    ]);
    if (!course) throw new NotFoundException('Course not found');
    if (!targetUser) throw new NotFoundException('User not found');
    if (targetUser.status !== 'ACTIVE') {
      throw new BadRequestException('Cannot grant enrollment to a suspended or deactivated user');
    }

    const existing = await this.prisma.enrollment.findUnique({
      where: { userId_courseId: { userId: targetUser.id, courseId } },
    });

    const now = new Date();
    const isExpired = existing?.expiresAt != null && existing.expiresAt <= now;
    const enrollment = existing
      ? await this.prisma.enrollment.update({
          where: { id: existing.id },
          data: {
            enrollmentStatus: 'ACTIVE',
            expiresAt: null,
            ...(existing.enrollmentStatus === 'REVOKED' || isExpired
              ? { accessSource: 'ADMIN_GRANT' }
              : {}),
          },
        })
      : await this.prisma.enrollment.create({
          data: {
            userId: targetUser.id,
            courseId,
            enrollmentStatus: 'ACTIVE',
            accessSource: 'ADMIN_GRANT',
          },
        });

    await this.audit.record({
      actorUserId: actor.id,
      actorRole: actor.role,
      actionType: 'ENROLLMENT_GRANT',
      targetResource: 'enrollment',
      targetId: enrollment.id,
      previousValues: existing ? { enrollmentStatus: existing.enrollmentStatus } : null,
      updatedValues: {
        courseId,
        userId: targetUser.id,
        enrollmentStatus: enrollment.enrollmentStatus,
        accessSource: enrollment.accessSource,
        reason: dto.reason?.trim() || null,
      },
      result: 'SUCCESS',
      requestId,
    });

    return {
      id: enrollment.id,
      courseId: enrollment.courseId,
      enrollmentStatus: enrollment.enrollmentStatus,
      accessSource: enrollment.accessSource,
      enrolledAt: enrollment.enrolledAt,
      student: {
        id: targetUser.id,
        name: targetUser.profile?.name ?? 'Guest',
        phoneMasked: maskPhone(targetUser.phone),
        status: targetUser.status,
      },
    };
  }

  async updateEnrollmentStatus(
    actor: User,
    enrollmentId: string,
    dto: AdminUpdateEnrollmentStatusDto,
    requestId: string,
  ) {
    const existing = await this.prisma.enrollment.findUnique({
      where: { id: enrollmentId },
      include: {
        user: { select: { id: true, phone: true, status: true, profile: { select: { name: true } } } },
      },
    });
    if (!existing) throw new NotFoundException('Enrollment not found');

    const updated = await this.prisma.enrollment.update({
      where: { id: enrollmentId },
      data: { enrollmentStatus: dto.enrollmentStatus },
    });

    await this.audit.record({
      actorUserId: actor.id,
      actorRole: actor.role,
      actionType: 'ENROLLMENT_STATUS_UPDATE',
      targetResource: 'enrollment',
      targetId: enrollmentId,
      previousValues: { enrollmentStatus: existing.enrollmentStatus },
      updatedValues: {
        enrollmentStatus: updated.enrollmentStatus,
        reason: dto.reason?.trim() || null,
      },
      result: 'SUCCESS',
      requestId,
    });

    return {
      id: updated.id,
      courseId: updated.courseId,
      enrollmentStatus: updated.enrollmentStatus,
      accessSource: updated.accessSource,
      enrolledAt: updated.enrolledAt,
      student: {
        id: existing.user.id,
        name: existing.user.profile?.name ?? 'Guest',
        phoneMasked: maskPhone(existing.user.phone),
        status: existing.user.status,
      },
    };
  }
}
