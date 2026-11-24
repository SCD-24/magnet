import { describe, expect, it } from 'vitest';
import {
  BrainEditLessonRequest,
  BrainGroupRequest,
  BrainGroupResponse,
  BrainLessonDetail,
  BrainLessonList,
  BrainPinLessonRequest,
  BrainSetModeRequest,
  BrainStartOverRequest,
  BrainStats,
} from './brain.js';
import { TaskFeedbackRequest, TaskFeedbackResponse } from './task-feedback.js';

const lesson = {
  id: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
  group: { kind: 'tool', name: 'web_search' },
  template: 'Narrow the query before retrying the search tool.',
  worked: 4,
  failed: 1,
  tasks_seen: 6,
  last_used: '2026-11-06T09:30:00Z',
  state: 'active',
  pinned: false,
  paused: false,
  version: 3,
  provenance: {
    task_count: 6,
    first_seen: '2026-10-01T08:00:00+02:00',
    last_seen: '2026-11-06T09:30:00Z',
    clean_evidence: true,
    taint_only: false,
  },
};

const edit = { user_text: 'Retry with two keywords.', expected_version: 3 };

describe('BrainLessonList and BrainLessonDetail', () => {
  it('parse a listing with group totals and a detail with evidence task ids', () => {
    const totals = { group: lesson.group, lesson_count: 1, worked: 4, failed: 1, paused: false };
    expect(BrainLessonList.safeParse({ groups: [totals], lessons: [lesson] }).success).toBe(true);
    expect(
      BrainLessonDetail.safeParse({ lesson: { ...lesson, last_used: null }, task_ids: ['t_1'] })
        .success,
    ).toBe(true);
  });

  it('accept group totals with paused true and with paused false', () => {
    const totals = { group: lesson.group, lesson_count: 0, worked: 0, failed: 0 };
    for (const paused of [true, false]) {
      expect(
        BrainLessonList.safeParse({ groups: [{ ...totals, paused }], lessons: [] }).success,
      ).toBe(true);
    }
  });

  it('reject group totals without a boolean paused', () => {
    const totals = { group: lesson.group, lesson_count: 0, worked: 0, failed: 0 };
    for (const paused of [undefined, 'true', 1]) {
      expect(
        BrainLessonList.safeParse({ groups: [{ ...totals, paused }], lessons: [] }).success,
      ).toBe(false);
    }
  });

  it('reject an unknown state, a timestamp without offset and an unknown group kind', () => {
    expect(
      BrainLessonList.safeParse({ groups: [], lessons: [{ ...lesson, state: 'deleted' }] }).success,
    ).toBe(false);
    expect(
      BrainLessonList.safeParse({
        groups: [],
        lessons: [{ ...lesson, last_used: '2026-11-06T09:30:00' }],
      }).success,
    ).toBe(false);
    expect(
      BrainLessonList.safeParse({
        groups: [],
        lessons: [{ ...lesson, group: { kind: 'lesson', name: 'x' } }],
      }).success,
    ).toBe(false);
  });

  it('accept a lesson with paused true and with paused false', () => {
    for (const paused of [true, false]) {
      expect(
        BrainLessonList.safeParse({ groups: [], lessons: [{ ...lesson, paused }] }).success,
      ).toBe(true);
    }
  });

  it('reject a lesson without a boolean paused', () => {
    for (const paused of [undefined, 'true', 1]) {
      expect(
        BrainLessonList.safeParse({ groups: [], lessons: [{ ...lesson, paused }] }).success,
      ).toBe(false);
    }
  });
});

describe('BrainGroupResponse', () => {
  it('accepts paused true and paused false', () => {
    expect(BrainGroupResponse.safeParse({ paused: true }).success).toBe(true);
    expect(BrainGroupResponse.safeParse({ paused: false }).success).toBe(true);
  });

  it('rejects a missing or non-boolean paused flag', () => {
    for (const bad of [{}, { paused: 'true' }, { paused: 1 }]) {
      expect(BrainGroupResponse.safeParse(bad).success).toBe(false);
    }
  });
});

describe('BrainPinLessonRequest', () => {
  it('accepts a boolean pinned flag', () => {
    expect(BrainPinLessonRequest.safeParse({ pinned: true }).success).toBe(true);
    expect(BrainPinLessonRequest.safeParse({ pinned: false }).success).toBe(true);
  });

  it('rejects a missing, non-boolean or extra-keyed body', () => {
    for (const bad of [{}, { pinned: 'yes' }, { pinned: true, extra: 1 }]) {
      expect(BrainPinLessonRequest.safeParse(bad).success).toBe(false);
    }
  });
});

describe('BrainEditLessonRequest', () => {
  it('accepts non-blank user text up to the bound with a version', () => {
    expect(BrainEditLessonRequest.safeParse(edit).success).toBe(true);
    expect(BrainEditLessonRequest.safeParse({ ...edit, user_text: 'x'.repeat(1000) }).success).toBe(
      true,
    );
  });

  it('rejects empty, blank, over-long and unversioned text or extra keys', () => {
    const bad = [
      { ...edit, user_text: '' },
      { ...edit, user_text: '   ' },
      { ...edit, user_text: 'x'.repeat(1001) },
      { ...edit, expected_version: undefined },
      { ...edit, expected_version: -1 },
      { ...edit, expected_version: 1.5 },
      { ...edit, extra: 'x' },
    ];
    for (const body of bad) {
      expect(BrainEditLessonRequest.safeParse(body).success).toBe(false);
    }
  });
});

describe('BrainGroupRequest', () => {
  it('accepts a tool or a program group', () => {
    expect(BrainGroupRequest.safeParse({ kind: 'tool', name: 'web_search' }).success).toBe(true);
    expect(BrainGroupRequest.safeParse({ kind: 'program', name: 'nightly' }).success).toBe(true);
  });

  it('rejects an unknown kind, an empty name or extra keys', () => {
    for (const bad of [
      { kind: 'lesson', name: 'web_search' },
      { kind: 'tool', name: '' },
      { kind: 'tool', name: 'x'.repeat(201) },
      { kind: 'tool', name: 'web_search', extra: 1 },
    ]) {
      expect(BrainGroupRequest.safeParse(bad).success).toBe(false);
    }
  });
});

describe('BrainSetModeRequest', () => {
  it('accepts off, shadow and on', () => {
    for (const mode of ['off', 'shadow', 'on']) {
      expect(BrainSetModeRequest.safeParse({ mode }).success).toBe(true);
    }
  });

  it('rejects another mode, the proto enum name or extra keys', () => {
    for (const bad of [
      { mode: 'auto' },
      { mode: 'BRAIN_MODE_ON' },
      { mode: 'on', agent_id: 'a' },
    ]) {
      expect(BrainSetModeRequest.safeParse(bad).success).toBe(false);
    }
  });
});

describe('BrainStartOverRequest', () => {
  it('accepts a boolean confirm_clear_deleted flag', () => {
    expect(BrainStartOverRequest.safeParse({ confirm_clear_deleted: false }).success).toBe(true);
    expect(BrainStartOverRequest.safeParse({ confirm_clear_deleted: true }).success).toBe(true);
  });

  it('rejects a missing, non-boolean or extra-keyed body', () => {
    for (const bad of [
      {},
      { confirm_clear_deleted: 'true' },
      { confirm_clear_deleted: true, x: 1 },
    ]) {
      expect(BrainStartOverRequest.safeParse(bad).success).toBe(false);
    }
  });
});

const stats = {
  lessons_by_state: { candidate: 1, active: 2, strong: 3, archived: 4, deleted: 5 },
  shadow_would_have_served: 6,
  recoveries_scored: 4,
  matched_own_recovery: 2,
};

describe('BrainStats', () => {
  it('accepts stats without the optional impact fields', () => {
    expect(BrainStats.safeParse(stats).success).toBe(true);
  });

  it('accepts the impact fields and the health comparison', () => {
    const full = {
      ...stats,
      failures_avoided: 7,
      time_saved_ms: 3_000_000_000,
      lesson_tasks: 12,
      health: {
        with_lesson_tasks: 8,
        with_lesson_bad: 1,
        without_lesson_tasks: 20,
        without_lesson_bad: 6,
      },
    };
    expect(BrainStats.parse(full)).toEqual(full);
  });

  it('rejects a negative impact count and an incomplete health comparison', () => {
    expect(BrainStats.safeParse({ ...stats, failures_avoided: -1 }).success).toBe(false);
    expect(BrainStats.safeParse({ ...stats, health: { with_lesson_tasks: 1 } }).success).toBe(
      false,
    );
  });

  it('accepts the job fields present as true, present as false, or absent', () => {
    for (const extra of [
      { job_enabled: true, job_interval_ms: 60_000 },
      { job_enabled: false, job_interval_ms: 0 },
      {},
    ]) {
      expect(BrainStats.safeParse({ ...stats, ...extra }).success).toBe(true);
    }
  });

  it('rejects a non-boolean job_enabled and a negative job_interval_ms', () => {
    expect(BrainStats.safeParse({ ...stats, job_enabled: 'true' }).success).toBe(false);
    expect(BrainStats.safeParse({ ...stats, job_interval_ms: -1 }).success).toBe(false);
  });
});

describe('TaskFeedbackRequest and TaskFeedbackResponse', () => {
  it('accepts up and down verdicts', () => {
    for (const verdict of ['up', 'down']) {
      expect(TaskFeedbackRequest.safeParse({ verdict }).success).toBe(true);
      expect(TaskFeedbackResponse.safeParse({ taskId: 'T1', verdict }).success).toBe(true);
    }
  });

  it('rejects other verdicts and, on the request, extra keys', () => {
    expect(TaskFeedbackRequest.safeParse({ verdict: 'meh' }).success).toBe(false);
    expect(TaskFeedbackRequest.safeParse({ verdict: 'up', x: 1 }).success).toBe(false);
    expect(TaskFeedbackResponse.safeParse({ taskId: 'T1' }).success).toBe(false);
  });
});
