import type { BrainLesson, BrainLessonList } from '@magnet/api-contract';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { BrainPage } from './BrainPage';
import type { BrainApi } from './brainApi';
import { useBrainRoute } from './useBrainRoute';

const GIT = { kind: 'tool', name: 'git' } as const;
const EMPTY: BrainLessonList = { groups: [], lessons: [] };
const STATS = {
  lessons_by_state: { candidate: 0, active: 1, strong: 0, archived: 0, deleted: 0 },
  shadow_would_have_served: 0,
  recoveries_scored: 0,
  matched_own_recovery: 0,
  failures_avoided: 0,
  time_saved_ms: 0,
  lesson_tasks: 0,
  health: {
    with_lesson_tasks: 0,
    with_lesson_bad: 0,
    without_lesson_tasks: 0,
    without_lesson_bad: 0,
  },
};
const L1: BrainLesson = {
  id: 'L1',
  group: GIT,
  template: 'Text of L1',
  worked: 1,
  failed: 0,
  tasks_seen: 1,
  last_used: null,
  state: 'active',
  pinned: false,
  paused: false,
  version: 1,
  provenance: {
    task_count: 1,
    first_seen: '2026-01-02T10:00:00Z',
    last_seen: '2026-03-04T10:00:00Z',
    clean_evidence: true,
    taint_only: false,
  },
};
const TOOLS: BrainLessonList = {
  groups: [{ group: GIT, lesson_count: 1, worked: 1, failed: 0, paused: false }],
  lessons: [L1],
};
const GONE = 'That lesson is no longer available.';

function makeBrain() {
  return {
    listLessons: jest.fn(async (query?: { groupBy?: string }) =>
      query?.groupBy === 'program' ? EMPTY : TOOLS,
    ),
    getLesson: jest.fn(),
    pinLesson: jest.fn(),
    editLesson: jest.fn(),
    deleteLesson: jest.fn(),
    pauseGroup: jest.fn(),
    deleteGroup: jest.fn(),
    getMode: jest.fn().mockResolvedValue({ agent_id: null, mode: 'off' }),
    setMode: jest.fn(),
    getAgentMode: jest.fn(),
    setAgentMode: jest.fn(),
    startOver: jest.fn(),
    stats: jest.fn().mockResolvedValue(STATS),
  } satisfies Record<keyof BrainApi, jest.Mock>;
}

function Shell() {
  const route = useBrainRoute(true);
  return (
    <>
      <button type="button" onClick={route.hide}>
        Leave
      </button>
      {route.open && <BrainPage api={makeBrain()} agents={[]} onUnauthorized={jest.fn()} />}
    </>
  );
}

const scrollIntoView = jest.fn();

beforeEach(() => {
  Element.prototype.scrollIntoView = scrollIntoView;
});
afterEach(() => {
  scrollIntoView.mockClear();
  window.history.replaceState({}, '', '/');
});

describe('Brain lesson focus', () => {
  it('focuses, shows and scrolls to the lesson named in the address', async () => {
    window.history.replaceState({}, '', '/brain#lesson-L1');
    render(<Shell />);
    const heading = await screen.findByRole('heading', { name: /Text of L1/ });
    expect(heading).toHaveFocus();
    expect(scrollIntoView).toHaveBeenCalled();
    expect(screen.queryByText(GONE)).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('says so in plain text when the lesson is not in the loaded list', async () => {
    window.history.replaceState({}, '', '/brain#lesson-L9');
    render(<Shell />);
    expect(await screen.findByText(GONE)).toBeVisible();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('alert', { name: GONE })).toBeNull();
  });

  it('shows no notice when no lesson is focused', async () => {
    window.history.replaceState({}, '', '/brain');
    render(<Shell />);
    await screen.findByRole('heading', { name: /Text of L1/ });
    expect(screen.queryByText(GONE)).toBeNull();
  });

  it('clears the focus when the page is left', async () => {
    window.history.replaceState({}, '', '/brain#lesson-L9');
    render(<Shell />);
    await screen.findByText(GONE);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Leave' })));
    expect(screen.queryByText(GONE)).toBeNull();
    expect(window.location.hash).toBe('');
  });
});

describe('useBrainRoute focus', () => {
  it('carries the lesson id with show and drops it on hide and leave', () => {
    const { result } = renderHook(() => useBrainRoute(true));
    expect(result.current.focusLessonId).toBeNull();
    act(() => result.current.show('L 1'));
    expect([result.current.open, result.current.focusLessonId]).toEqual([true, 'L 1']);
    act(() => result.current.hide());
    expect([result.current.open, result.current.focusLessonId]).toEqual([false, null]);
    act(() => result.current.show('L2'));
    act(() => result.current.leave());
    expect(result.current.focusLessonId).toBeNull();
  });

  it('names no lesson on a plain show', () => {
    const { result } = renderHook(() => useBrainRoute(true));
    act(() => result.current.show());
    expect(result.current.focusLessonId).toBeNull();
  });

  it('updates every mounted instance', () => {
    const a = renderHook(() => useBrainRoute(true));
    const b = renderHook(() => useBrainRoute(true));
    act(() => a.result.current.show('L1'));
    expect([b.result.current.open, b.result.current.focusLessonId]).toEqual([true, 'L1']);
    act(() => b.result.current.hide());
    expect(a.result.current.focusLessonId).toBeNull();
  });
});
