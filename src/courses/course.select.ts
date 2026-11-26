import type { Prisma } from '../generated/prisma/client.js';

export const publicCourse = {
  id: true, categoryId: true, title: true, slug: true, shortDescription: true,
  fullDescription: true, thumbnailReference: true, instructorName: true,
  priceMinor: true, currency: true, difficultyLevel: true, durationSeconds: true,
} satisfies Prisma.CourseSelect;
export const publicLesson = {
  id: true, courseId: true, title: true, description: true, displayOrder: true,
  durationSeconds: true, isPreview: true,
} satisfies Prisma.LessonSelect;
export const publishedCourse = { publicationStatus: 'PUBLISHED', category: { isActive: true } } satisfies Prisma.CourseWhereInput;
export type CourseCard = Prisma.CourseGetPayload<{ select: typeof publicCourse }>;
