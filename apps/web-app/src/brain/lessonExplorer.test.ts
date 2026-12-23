import type { BrainLesson, BrainLessonGroupTotals } from '@magnet/api-contract';
import {
  dedupeLessons,
  filterAndSortGroups,
  filterLessons,
  lessonFilterCounts,
  paginate,
  sortLessons,
  successRate,
} from './lessonExplorer';

const BASE_PROVENANCE = {
  task_count: 2,
  first_seen: '2026-02-01T00:00:00Z',
  last_seen: '2026-03-01T00:00:00Z',
  clean_evidence: true,
  taint_only: false,
};

function makeLesson(id: string, over: Partial<BrainLesson> = {}): BrainLesson {
  return {
    id,
    group: { kind: 'tool', name: 'git' },
    template: `Lesson ${id}`,
    worked: 3,
    failed: 0,
    tasks_seen: 3,
    last_used: '2026-03-05T00:00:00Z',
    state: 'active',
    pinned: false,
    paused: false,
    version: 1,
    provenance: BASE_PROVENANCE,
    ...over,
  };
}

describe('lessonExplorer', () => {
  it('computes successRate cleanly and returns null when unused', () => {
    expect(successRate(0, 0)).toBeNull();
    expect(successRate(9, 1)).toBe(90);
    expect(successRate(0, 4)).toBe(0);
  });

  it('deduplicates lessons across tool and program views while recording both group names', () => {
    const toolL1 = makeLesson('L1', { group: { kind: 'tool', name: 'computer' } });
    const progL1 = makeLesson('L1', { group: { kind: 'program', name: 'pytest' } });
    const progL2 = makeLesson('L2', { group: { kind: 'program', name: 'cargo' } });
    const { lessons, groupsByLesson } = dedupeLessons([toolL1], [progL1, progL2]);
    expect(lessons.map((l) => l.id)).toEqual(['L1', 'L2']);
    expect(groupsByLesson.get('L1')).toEqual({ tool: 'computer', program: 'pytest' });
    expect(groupsByLesson.get('L2')).toEqual({ program: 'cargo' });
  });

  it('sorts groups by count, failures, failure rate, and name', () => {
    const groups: BrainLessonGroupTotals[] = [
      {
        group: { kind: 'tool', name: 'git' },
        lesson_count: 10,
        worked: 90,
        failed: 10,
        paused: false,
      },
      {
        group: { kind: 'tool', name: 'npm' },
        lesson_count: 50,
        worked: 10,
        failed: 40,
        paused: false,
      },
      {
        group: { kind: 'tool', name: 'aws' },
        lesson_count: 5,
        worked: 1,
        failed: 9,
        paused: false,
      },
    ];
    expect(filterAndSortGroups(groups, '', 'count').map((g) => g.group.name)).toEqual([
      'npm',
      'git',
      'aws',
    ]);
    expect(filterAndSortGroups(groups, '', 'fail_rate').map((g) => g.group.name)).toEqual([
      'aws',
      'npm',
      'git',
    ]);
    expect(filterAndSortGroups(groups, '', 'name').map((g) => g.group.name)).toEqual([
      'aws',
      'git',
      'npm',
    ]);
    expect(filterAndSortGroups(groups, 'np', 'count').map((g) => g.group.name)).toEqual(['npm']);
  });

  it('filters lessons by state, failing, unused, and cross-group query', () => {
    const list = [
      makeLesson('L1', { state: 'strong', worked: 10, failed: 0 }),
      makeLesson('L2', { state: 'candidate', worked: 1, failed: 5, last_used: null }),
      makeLesson('L3', { state: 'active', pinned: true, paused: true }),
    ];
    const meta = new Map([['L1', { tool: 'git', program: 'pytest' }]]);
    expect(filterLessons(list, '', 'failing').map((l) => l.id)).toEqual(['L2']);
    expect(filterLessons(list, '', 'unused').map((l) => l.id)).toEqual(['L2']);
    expect(filterLessons(list, 'pytest', 'all', meta).map((l) => l.id)).toEqual(['L1']);
    expect(lessonFilterCounts(list)).toMatchObject({
      all: 3,
      strong: 1,
      active: 1,
      candidate: 1,
      pinned: 1,
      paused: 1,
      failing: 1,
      unused: 1,
    });
  });

  it('sorts and paginates thousands of lessons deterministically', () => {
    const many = Array.from({ length: 120 }, (_, i) =>
      makeLesson(`L-${String(i).padStart(3, '0')}`, {
        worked: i,
        failed: i % 5,
        tasks_seen: i + 1,
      }),
    );
    const sorted = sortLessons(many, 'worked');
    expect(sorted[0]?.id).toBe('L-119');
    const page2 = paginate(sorted, 2, 25);
    expect(page2.safePage).toBe(2);
    expect(page2.totalPages).toBe(5);
    expect(page2.start).toBe(26);
    expect(page2.end).toBe(50);
    expect(page2.slice).toHaveLength(25);
    expect(paginate(sorted, 99, 25).safePage).toBe(5);
  });
});
