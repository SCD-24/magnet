import type { BrainGroupKind, BrainLesson, BrainLessonGroupTotals } from '@magnet/api-contract';

export type LessonFilter =
  'all' | 'strong' | 'active' | 'candidate' | 'pinned' | 'paused' | 'failing' | 'unused';

export type LessonSort = 'worked' | 'failed' | 'fail_rate' | 'recent' | 'tasks' | 'newest';

export type GroupSort = 'count' | 'failed' | 'fail_rate' | 'name';

export type SelectedGroup = { kind: BrainGroupKind; name: string } | null;

export interface LessonGroupsMeta {
  tool?: string;
  program?: string;
}

export interface PageSlice<T> {
  slice: T[];
  safePage: number;
  totalPages: number;
  start: number;
  end: number;
}

const PERCENT_SCALE = 100;
export const DEFAULT_PAGE_SIZE = 25;
export const GROUP_SIDEBAR_BATCH = 40;

export function successRate(worked: number, failed: number): number | null {
  const total = worked + failed;
  if (total === 0) return null;
  return Math.round((worked / total) * PERCENT_SCALE);
}

export function failureRate(worked: number, failed: number): number {
  const total = worked + failed;
  if (total === 0) return 0;
  return failed / total;
}

export function dedupeLessons(
  toolLessons: BrainLesson[],
  programLessons: BrainLesson[],
): { lessons: BrainLesson[]; groupsByLesson: Map<string, LessonGroupsMeta> } {
  const byId = new Map<string, BrainLesson>();
  const groupsByLesson = new Map<string, LessonGroupsMeta>();
  for (const item of toolLessons) {
    byId.set(item.id, item);
    groupsByLesson.set(item.id, { tool: item.group.name });
  }
  for (const item of programLessons) {
    if (!byId.has(item.id)) byId.set(item.id, item);
    const meta = groupsByLesson.get(item.id) ?? {};
    groupsByLesson.set(item.id, { ...meta, program: item.group.name });
  }
  return { lessons: [...byId.values()], groupsByLesson };
}

function compareGroupByMetric(
  a: BrainLessonGroupTotals,
  b: BrainLessonGroupTotals,
  sort: GroupSort,
): number {
  if (sort === 'name') return a.group.name.localeCompare(b.group.name);
  if (sort === 'failed') return b.failed - a.failed || b.lesson_count - a.lesson_count;
  if (sort === 'fail_rate') {
    const diff = failureRate(b.worked, b.failed) - failureRate(a.worked, a.failed);
    return diff !== 0 ? diff : b.failed - a.failed;
  }
  return b.lesson_count - a.lesson_count || b.worked - a.worked;
}

export function filterAndSortGroups(
  groups: BrainLessonGroupTotals[],
  query: string,
  sort: GroupSort,
): BrainLessonGroupTotals[] {
  const trimmed = query.trim().toLowerCase();
  const filtered = trimmed
    ? groups.filter((item) => item.group.name.toLowerCase().includes(trimmed))
    : groups;
  return [...filtered].sort(
    (a, b) => compareGroupByMetric(a, b, sort) || a.group.name.localeCompare(b.group.name),
  );
}

export function lessonMatchesFilter(lesson: BrainLesson, filter: LessonFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'pinned') return lesson.pinned;
  if (filter === 'paused') return lesson.paused;
  if (filter === 'failing') return lesson.failed > 0;
  if (filter === 'unused') return lesson.last_used === null;
  return lesson.state === filter;
}

export function lessonMatchesQuery(
  lesson: BrainLesson,
  query: string,
  meta?: LessonGroupsMeta,
): boolean {
  if (!query) return true;
  const hay = [
    lesson.template,
    lesson.group.name,
    meta?.tool ?? '',
    meta?.program ?? '',
    lesson.state,
  ]
    .join(' ')
    .toLowerCase();
  return query
    .split(/\s+/)
    .filter(Boolean)
    .every((term) => hay.includes(term));
}

export function filterLessons(
  lessons: BrainLesson[],
  query: string,
  filter: LessonFilter,
  groupsByLesson?: Map<string, LessonGroupsMeta>,
): BrainLesson[] {
  const trimmed = query.trim().toLowerCase();
  return lessons.filter(
    (item) =>
      lessonMatchesFilter(item, filter) &&
      lessonMatchesQuery(item, trimmed, groupsByLesson?.get(item.id)),
  );
}

function isoTime(iso: string | null): number {
  if (iso === null) return 0;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function compareLessonMetric(a: BrainLesson, b: BrainLesson, sort: LessonSort): number {
  if (sort === 'failed') return b.failed - a.failed || b.tasks_seen - a.tasks_seen;
  if (sort === 'fail_rate') {
    const diff = failureRate(b.worked, b.failed) - failureRate(a.worked, a.failed);
    return diff !== 0 ? diff : b.failed - a.failed;
  }
  if (sort === 'recent') return isoTime(b.last_used) - isoTime(a.last_used);
  if (sort === 'tasks') return b.tasks_seen - a.tasks_seen;
  if (sort === 'newest') return isoTime(b.provenance.first_seen) - isoTime(a.provenance.first_seen);
  return b.worked - a.worked || b.tasks_seen - a.tasks_seen;
}

export function sortLessons(lessons: BrainLesson[], sort: LessonSort): BrainLesson[] {
  return [...lessons].sort((a, b) => compareLessonMetric(a, b, sort) || a.id.localeCompare(b.id));
}

export function lessonFilterCounts(lessons: BrainLesson[]): Record<LessonFilter, number> {
  const counts: Record<LessonFilter, number> = {
    all: lessons.length,
    strong: 0,
    active: 0,
    candidate: 0,
    pinned: 0,
    paused: 0,
    failing: 0,
    unused: 0,
  };
  for (const item of lessons) {
    if (item.state === 'strong') counts.strong += 1;
    else if (item.state === 'active') counts.active += 1;
    else if (item.state === 'candidate') counts.candidate += 1;
    if (item.pinned) counts.pinned += 1;
    if (item.paused) counts.paused += 1;
    if (item.failed > 0) counts.failing += 1;
    if (item.last_used === null) counts.unused += 1;
  }
  return counts;
}

export function paginate<T>(items: T[], page: number, pageSize: number): PageSlice<T> {
  const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
  const safePage = Math.min(Math.max(1, page), totalPages);
  const startIndex = (safePage - 1) * pageSize;
  const slice = items.slice(startIndex, startIndex + pageSize);
  const start = items.length === 0 ? 0 : startIndex + 1;
  const end = startIndex + slice.length;
  return { slice, safePage, totalPages, start, end };
}
