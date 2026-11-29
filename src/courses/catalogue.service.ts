import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service.js';
import type { CatalogueQuery, PageQuery } from './course.dto.js';
import {
  formatPublicCourse,
  formatPublicLesson,
  publicCourse,
  publicLesson,
  publicVisibleCourse,
} from './course.select.js';
import type { Prisma } from '../generated/prisma/client.js';

@Injectable()
export class CatalogueService {
  constructor(private readonly db: PrismaService) {}
  async categories(query: PageQuery) {
    const where = { isActive: true };
    const [items, total] = await this.db.$transaction([
      this.db.category.findMany({ where, select: { id: true, name: true, slug: true, description: true, displayOrder: true }, orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }], skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
      this.db.category.count({ where }),
    ], { isolationLevel: 'RepeatableRead' });
    return { items, total, page: query.page, pageSize: query.pageSize };
  }
  async courses(query: CatalogueQuery) {
    const where: Prisma.CourseWhereInput = { ...publicVisibleCourse,
      ...(query.categoryId ? { categoryId: query.categoryId } : {}),
      ...(query.difficultyLevel ? { difficultyLevel: query.difficultyLevel } : {}),
      ...(query.featured !== undefined ? { isFeatured: query.featured } : {}),
      ...(query.search ? { OR: [{ title: { contains: query.search, mode: 'insensitive' } }, { shortDescription: { contains: query.search, mode: 'insensitive' } }] } : {}),
    };
    const [items, total] = await this.db.$transaction([
      this.db.course.findMany({ where, select: publicCourse, orderBy: [{ title: 'asc' }, { id: 'asc' }], skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
      this.db.course.count({ where }),
    ], { isolationLevel: 'RepeatableRead' });
    return { items: items.map(formatPublicCourse), total, page: query.page, pageSize: query.pageSize };
  }
  async course(id: string) {
    const course = await this.db.course.findFirst({ where: { id, ...publicVisibleCourse }, select: publicCourse });
    if (!course) throw new NotFoundException();
    return formatPublicCourse(course);
  }
  async lessons(courseId: string, query: PageQuery) {
    // Repeatable snapshot prevents publication changes leaking lesson metadata mid-request.
    return this.db.$transaction(async tx => {
      if (!await tx.course.findFirst({ where: { id: courseId, ...publicVisibleCourse }, select: { id: true } })) throw new NotFoundException();
      const where = { courseId, publicationStatus: 'PUBLISHED' as const };
      const items = await tx.lesson.findMany({ where, select: publicLesson, orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }], skip: (query.page - 1) * query.pageSize, take: query.pageSize });
      return { items: items.map(formatPublicLesson), total: await tx.lesson.count({ where }), page: query.page, pageSize: query.pageSize };
    }, { isolationLevel: 'RepeatableRead' });
  }
}
