import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarizeProgress } from '../src/courses/progress-summary.js';
const lessons = [{ id: 'a', title: 'A', displayOrder: 0, durationSeconds: 60 }, { id: 'b', title: 'B', displayOrder: 1, durationSeconds: 60 }];
test('new learning resumes the first lesson without claiming completion', () => {
  const result = summarizeProgress(lessons, []);
  assert.equal(result.completionPercentage, 0);
  assert.deepEqual(result.resume, { lessonId: 'a', positionSeconds: 0 });
  assert.equal(result.clientReported, true);
});
test('summary excludes unpublished lessons and calculates published denominator', () => {
  const result = summarizeProgress(lessons, [{ lessonId: 'a', lastPositionSeconds: 60, completionStatus: 'COMPLETED', updatedAt: new Date() }, { lessonId: 'private', lastPositionSeconds: 10, completionStatus: 'COMPLETED', updatedAt: new Date() }]);
  assert.equal(result.completedLessons, 1);
  assert.equal(result.completionPercentage, 50);
  assert.deepEqual(result.resume, { lessonId: 'b', positionSeconds: 0 });
});
test('empty and fully completed courses have safe resume states', () => {
  assert.equal(summarizeProgress([], []).completionPercentage, 0);
  const result = summarizeProgress(lessons, lessons.map(l => ({ lessonId: l.id, lastPositionSeconds: 60, completionStatus: 'COMPLETED', updatedAt: new Date() })));
  assert.equal(result.completionPercentage, 100);
  assert.equal(result.resume, null);
});
test('recent unfinished lesson resumes at stored position bounded to revised duration', () => {
  const result = summarizeProgress(lessons, [{ lessonId: 'b', lastPositionSeconds: 90, completionStatus: 'IN_PROGRESS', updatedAt: new Date() }]);
  assert.deepEqual(result.resume, { lessonId: 'b', positionSeconds: 60 });
});
