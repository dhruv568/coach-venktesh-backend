import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  HttpsReferenceMediaStorageProvider,
  isValidPublicHttpsUrl,
  normalizeOptionalHttpsUrl,
} from '../src/common/media-storage.js';
import { isApprovedInternalRoute } from '../src/remote-config/remote-config.dto.js';
import { formatPublicCourse, formatPublicLesson } from '../src/courses/course.select.js';

test('media storage validates public HTTPS URLs and rejects unsafe schemes or local hosts', () => {
  const provider = new HttpsReferenceMediaStorageProvider();
  assert.equal(
    provider.validateImageReference('https://cdn.example.com/banners/hero.png'),
    'https://cdn.example.com/banners/hero.png',
  );
  assert.equal(provider.resolvePublicUrl('https://cdn.example.com/a.jpg'), 'https://cdn.example.com/a.jpg');
  assert.equal(provider.resolvePublicUrl('http://cdn.example.com/a.jpg'), null);
  assert.equal(normalizeOptionalHttpsUrl('   '), null);

  for (const unsafe of [
    'http://cdn.example.com/a.png',
    'javascript:alert(1)',
    'data:image/png;base64,AAAA',
    'https://localhost/a.png',
    'https://127.0.0.1/a.png',
    'https://192.168.1.10/a.png',
    'https://user:pass@cdn.example.com/a.png',
  ]) {
    assert.equal(isValidPublicHttpsUrl(unsafe), false, `Expected ${unsafe} to be rejected`);
    assert.throws(() => provider.validateImageReference(unsafe));
  }
});

test('media storage prepareUpload fails closed cleanly until upload provider is configured', async () => {
  const provider = new HttpsReferenceMediaStorageProvider();
  await assert.rejects(
    provider.prepareUpload({
      purpose: 'banner',
      fileName: 'hero.png',
      mimeType: 'image/png',
      fileSizeBytes: 1024,
    }),
  );
});

test('isApprovedInternalRoute accepts Flutter GoRouter destinations and rejects unsafe routes', () => {
  for (const ok of [
    '/home',
    '/courses',
    '/courses/learning',
    '/courses?category=Meditation',
    '/courses/course/abc-123',
    '/live',
    '/bookings',
    '/bookings/services',
    '/profile/settings',
  ]) {
    assert.equal(isApprovedInternalRoute(ok), true, `Expected ${ok} to be approved`);
  }

  for (const bad of [
    'https://evil.example.com',
    '//evil.example.com',
    '/courses/../admin',
    '/super-admin',
    'courses',
  ]) {
    assert.equal(isApprovedInternalRoute(bad), false, `Expected ${bad} to be rejected`);
  }
});

test('course and lesson formatters expose Flutter contract fields and hide raw invalid refs', () => {
  const course = formatPublicCourse({
    id: '00000000-0000-4000-8000-000000000001',
    categoryId: '00000000-0000-4000-8000-000000000002',
    category: { id: '00000000-0000-4000-8000-000000000002', name: 'Meditation', slug: 'meditation' },
    title: 'Calm Mind',
    slug: 'calm-mind',
    shortDescription: 'Short',
    fullDescription: 'Full',
    thumbnailReference: 'https://cdn.example.com/course.png',
    instructorName: 'Dr. Venktesh',
    priceMinor: 99900,
    originalPriceMinor: 199900,
    currency: 'INR',
    validityLabel: '1 Year Access',
    validityDays: 365,
    deliveryLabel: 'Recorded HD',
    deliveryMode: 'RECORDED',
    difficultyLevel: 'BEGINNER',
    durationSeconds: 3600,
    isFeatured: true,
    isNew: true,
    outcomes: ['Inner peace', 'Daily clarity'],
  });
  assert.equal(course.thumbnailUrl, 'https://cdn.example.com/course.png');
  assert.deepEqual(course.benefits, ['Inner peace', 'Daily clarity']);
  assert.equal(course.originalPriceMinor, 199900);
  assert.equal(course.validityDays, 365);

  const lesson = formatPublicLesson({
    id: '00000000-0000-4000-8000-000000000003',
    courseId: course.id,
    moduleId: null,
    title: 'Lesson 1',
    description: 'Intro',
    displayOrder: 0,
    durationSeconds: 420,
    thumbnailReference: 'https://cdn.example.com/lesson.png',
    isPreview: true,
  });
  assert.equal(lesson.thumbnailReference, 'https://cdn.example.com/lesson.png');
  assert.equal(lesson.thumbnailUrl, 'https://cdn.example.com/lesson.png');
  assert.equal(lesson.durationSeconds, 420);
  assert.equal(lesson.duration, 420);
});
