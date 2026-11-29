import type { Prisma } from '../generated/prisma/client.js';
import { defaultMediaStorageProvider } from '../common/media-storage.js';

export const publicCourse = {
  id: true,
  categoryId: true,
  category: { select: { id: true, name: true, slug: true } },
  title: true,
  slug: true,
  shortDescription: true,
  fullDescription: true,
  thumbnailReference: true,
  instructorName: true,
  priceMinor: true,
  originalPriceMinor: true,
  currency: true,
  validityLabel: true,
  validityDays: true,
  deliveryLabel: true,
  deliveryMode: true,
  difficultyLevel: true,
  durationSeconds: true,
  isFeatured: true,
  isNew: true,
  outcomes: true,
} satisfies Prisma.CourseSelect;

export const publicLesson = {
  id: true,
  courseId: true,
  moduleId: true,
  title: true,
  description: true,
  displayOrder: true,
  durationSeconds: true,
  thumbnailReference: true,
  isPreview: true,
} satisfies Prisma.LessonSelect;

export const publishedCourse = {
  publicationStatus: 'PUBLISHED',
  category: { isActive: true },
} satisfies Prisma.CourseWhereInput;

export const publicVisibleCourse = {
  ...publishedCourse,
  visibility: 'PUBLIC',
} satisfies Prisma.CourseWhereInput;

export type CourseCard = Prisma.CourseGetPayload<{ select: typeof publicCourse }>;
export type PublicLessonRow = Prisma.LessonGetPayload<{ select: typeof publicLesson }>;

export function formatPublicCourse(course: CourseCard) {
  const outcomes = Array.isArray(course.outcomes) ? course.outcomes : [];
  return {
    ...course,
    thumbnailUrl: defaultMediaStorageProvider.resolvePublicUrl(course.thumbnailReference),
    outcomes,
    benefits: outcomes,
  };
}

export function formatPublicLesson(lesson: PublicLessonRow) {
  return {
    ...lesson,
    thumbnailUrl: defaultMediaStorageProvider.resolvePublicUrl(lesson.thumbnailReference),
    duration: lesson.durationSeconds,
  };
}
