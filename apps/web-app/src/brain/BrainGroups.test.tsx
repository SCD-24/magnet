import type { BrainLesson, BrainLessonList } from '@magnet/api-contract';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { BrainPage } from './BrainPage';
import type { BrainApi, BrainLessonQuery } from './brainApi';

const GIT = { kind: 'tool', name: 'git' } as const;
const NPM = { kind: 'tool', name: 'npm' } as const;
const PYTEST = { kind: 'program', name: 'pytest' } as const;
const PROVENANCE = {
  task_count: 1,
  first_seen: '2026-01-02T10:00:00Z',
  last_seen: '2026-03-04T10:00:00Z',
  clean_evidence: true,
  taint_only: false,
};
const STATS = {
  lessons_by_state: { candidate: 0, active: 3, strong: 0, archived: 0, deleted: 0 },
  shadow_would_have_served: 0,
  recoveries_scored: 0,
  matched_own_recovery: 0,
  failures_avoided: 4,
  time_saved_ms: 3_900_000,
  lesson_tasks: 40,
  health: {
    with_lesson_tasks: 40,
    with_lesson_bad: 2,
    without_lesson_tasks: 60,
    without_lesson_bad: 9,
  },
};

function lesson(id: string, extra: Partial<BrainLesson>): BrainLesson {
  return {
    id,
    group: GIT,
    template: `Text of ${id}`,
    worked: 1,
    failed: 0,
    tasks_seen: 1,
    last_used: null,
    state: 'active',
    pinned: false,
    paused: false,
    version: 1,
    provenance: PROVENANCE,
    ...extra,
  };
}

const totals = (group: BrainLesson['group'], count: number, paused = false) => ({
  group,
  lesson_count: count,
  worked: count,
  failed: 0,
  paused,
});
const TOOLS: BrainLessonList = {
  groups: [totals(GIT, 1), totals(NPM, 1, true)],
  lessons: [lesson('L1', {}), lesson('L2', { group: NPM, paused: true })],
};
const PROGRAMS: BrainLessonList = {
  groups: [totals(PYTEST, 1)],
  lessons: [lesson('L3', { group: PYTEST })],
};

function makeBrain() {
  return {
    listLessons: jest.fn(async (query?: BrainLessonQuery) =>
      query?.groupBy === 'program' ? PROGRAMS : TOOLS,
    ),
    getLesson: jest.fn(),
    pinLesson: jest.fn(),
    editLesson: jest.fn(),
    deleteLesson: jest.fn(),
    pauseGroup: jest.fn().mockResolvedValue({ paused: true }),
    deleteGroup: jest.fn().mockResolvedValue({ paused: false }),
    getMode: jest.fn().mockResolvedValue({ agent_id: null, mode: 'off' }),
    setMode: jest.fn(),
    getAgentMode: jest.fn(),
    setAgentMode: jest.fn(),
    startOver: jest.fn(),
    stats: jest.fn().mockResolvedValue(STATS),
  } satisfies Record<keyof BrainApi, jest.Mock>;
}

async function renderPage(brain = makeBrain()) {
  render(<BrainPage api={brain} agents={[]} onUnauthorized={jest.fn()} />);
  await screen.findByRole('complementary', { name: 'Lesson groups' });
  return brain;
}

const sidebar = () => screen.getByRole('complementary', { name: 'Lesson groups' });
const selectGroup = (name: string) =>
  fireEvent.click(within(sidebar()).getByRole('button', { name: new RegExp(`^${name}`) }));
const click = (el: HTMLElement) => act(async () => fireEvent.click(el));

describe('Brain groups', () => {
  it('switches between Tools and Programs in the sidebar and shows group totals', async () => {
    await renderPage();
    selectGroup('git');
    expect(screen.getByText('1 lesson, 1 worked, 0 failed, 100% success')).toBeVisible();
    fireEvent.click(within(sidebar()).getByRole('button', { name: /^Programs/ }));
    selectGroup('pytest');
    expect(screen.getByRole('region', { name: /Text of L3/ })).toBeVisible();
  });

  it('marks a paused group and its lessons with the word Paused, and offers Resume', async () => {
    await renderPage();
    selectGroup('npm');
    expect(screen.getByRole('button', { name: 'Resume group npm' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Pause group npm' })).toBeNull();
    expect(
      within(screen.getByRole('region', { name: /Text of L2/ })).getByText('Paused'),
    ).toBeVisible();
    selectGroup('git');
    expect(screen.getByRole('button', { name: 'Pause group git' })).toBeVisible();
  });

  it('pauses a running group at once and says so', async () => {
    const brain = await renderPage();
    selectGroup('git');
    await click(screen.getByRole('button', { name: 'Pause group git' }));
    expect(brain.pauseGroup).toHaveBeenCalledWith(GIT);
    expect(screen.getByText('git was paused.')).toBeVisible();
  });

  it('resumes a paused group with the same call and says so', async () => {
    const brain = await renderPage();
    brain.pauseGroup.mockResolvedValueOnce({ paused: false });
    selectGroup('npm');
    await click(screen.getByRole('button', { name: 'Resume group npm' }));
    expect(brain.pauseGroup).toHaveBeenCalledWith(NPM);
    expect(screen.getByText('npm was resumed.')).toBeVisible();
  });

  it('asks before deleting a group', async () => {
    const brain = await renderPage();
    selectGroup('git');
    fireEvent.click(screen.getByRole('button', { name: 'Delete group git' }));
    expect(brain.deleteGroup).not.toHaveBeenCalled();
    const confirm = screen.getByRole('dialog', { name: 'Delete group' });
    await click(within(confirm).getByRole('button', { name: 'Delete' }));
    expect(brain.deleteGroup).toHaveBeenCalledWith(GIT);
    expect(screen.getByText('git was deleted.')).toBeVisible();
  });

  it('does not show a tool as paused because its program is', async () => {
    const brain = makeBrain();
    const list = { groups: [totals(GIT, 1)], lessons: [lesson('L1', { paused: true })] };
    brain.listLessons.mockResolvedValue(list);
    await renderPage(brain);
    selectGroup('git');
    expect(screen.getByRole('button', { name: 'Pause group git' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Resume group git' })).toBeNull();
  });

  it('lists a paused group that has no lessons and resumes it', async () => {
    const brain = makeBrain();
    brain.listLessons.mockResolvedValue({ groups: [totals(GIT, 0, true)], lessons: [] });
    brain.pauseGroup.mockResolvedValueOnce({ paused: false });
    await renderPage(brain);
    selectGroup('git');
    expect(screen.getByText('No lessons in this group.')).toBeVisible();
    await click(screen.getByRole('button', { name: 'Resume group git' }));
    expect(brain.pauseGroup).toHaveBeenCalledWith(GIT);
  });

  it('sends one request for a double click on pause', async () => {
    const brain = await renderPage();
    selectGroup('git');
    const button = screen.getByRole('button', { name: 'Pause group git' });
    await act(async () => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    expect(brain.pauseGroup).toHaveBeenCalledTimes(1);
  });

  it('keeps distinct group entries for names that sanitize alike', async () => {
    const brain = makeBrain();
    const dotted = { kind: 'tool', name: 'web.fetch' } as const;
    const dashed = { kind: 'tool', name: 'web-fetch' } as const;
    brain.listLessons.mockResolvedValue({
      groups: [totals(dotted, 0), totals(dashed, 0)],
      lessons: [],
    });
    await renderPage(brain);
    expect(within(sidebar()).getByRole('button', { name: /^web\.fetch/ })).toBeVisible();
    expect(within(sidebar()).getByRole('button', { name: /^web-fetch/ })).toBeVisible();
  });
});
