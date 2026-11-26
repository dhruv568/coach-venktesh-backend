export interface SummaryLesson { id: string; title: string; displayOrder: number; durationSeconds: number }
export interface SummaryProgress { lessonId: string; lastPositionSeconds: number; completionStatus: string; updatedAt: Date }
export function summarizeProgress(lessons: SummaryLesson[], records: SummaryProgress[]) {
  const ordered = [...lessons].sort((a, b) => a.displayOrder - b.displayOrder || a.id.localeCompare(b.id));
  const ids = new Set(ordered.map(l => l.id));
  const visible = records.filter(p => ids.has(p.lessonId));
  const completed = new Set(visible.filter(p => p.completionStatus === 'COMPLETED').map(p => p.lessonId));
  const latest = [...visible].sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime() || a.lessonId.localeCompare(b.lessonId))[0];
  const last = ordered.find(l => l.id === latest?.lessonId);
  const resume = last && !completed.has(last.id) ? last : ordered.find(l => !completed.has(l.id));
  const position = resume ? visible.find(p => p.lessonId === resume.id)?.lastPositionSeconds ?? 0 : 0;
  return { totalLessons: ordered.length, completedLessons: completed.size, completedLessonIds: ordered.filter(l => completed.has(l.id)).map(l => l.id), completionPercentage: ordered.length ? Math.round(completed.size / ordered.length * 10000) / 100 : 0,
    lastAccessedLesson: last ? { id: last.id, title: last.title } : null,
    resume: resume ? { lessonId: resume.id, positionSeconds: Math.min(position, resume.durationSeconds) } : null,
    clientReported: true,
  };
}
