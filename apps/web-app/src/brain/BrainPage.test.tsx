import type { BrainLesson, BrainLessonList, BrainStats } from '@magnet/api-contract';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { App } from '../App';
import { ApiError, type Agent } from '../api';
import { makeApi } from '../test/appApi-harness';
import { makeAuth } from '../test/appHarness';
import { BrainPage } from './BrainPage';
import type { BrainApi, BrainLessonQuery } from './brainApi';
import { CONFLICT_TEXT } from './LessonCard';

const ATLAS: Agent = { id: 'A1', handle: '@atlas', status: 'active' };
const BOLT: Agent = { id: 'A2', handle: '@bolt', status: 'active' };
const PROVENANCE = {
  task_count: 3,
  first_seen: '2026-01-02T10:00:00Z',
  last_seen: '2026-03-04T10:00:00Z',
  clean_evidence: true,
  taint_only: false,
};
const GIT = { kind: 'tool', name: 'git' } as const;
const PYTEST = { kind: 'program', name: 'pytest' } as const;

function lesson(id: string, extra: Partial<BrainLesson>): BrainLesson {
  return {
    id,
    group: GIT,
    template: `Text of ${id}`,
    worked: 4,
    failed: 1,
    tasks_seen: 5,
    last_used: '2026-03-05T08:00:00Z',
    state: 'active',
    pinned: false,
    paused: false,
    version: 7,
    provenance: PROVENANCE,
    ...extra,
  };
}

const L1 = lesson('L1', { state: 'candidate' });
const L2 = lesson('L2', { pinned: true, last_used: null });
const L3 = lesson('L3', { group: PYTEST, provenance: { ...PROVENANCE, taint_only: true } });
const TOOL_LIST: BrainLessonList = {
  groups: [{ group: GIT, lesson_count: 2, worked: 8, failed: 2, paused: false }],
  lessons: [L1, L2],
};
const PROGRAM_LIST: BrainLessonList = {
  groups: [{ group: PYTEST, lesson_count: 1, worked: 4, failed: 1, paused: false }],
  lessons: [L3],
};
const STATS: BrainStats = {
  lessons_by_state: { candidate: 1, active: 2, strong: 0, archived: 0, deleted: 3 },
  shadow_would_have_served: 9,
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

function makeBrain() {
  return {
    listLessons: jest.fn(async (query?: BrainLessonQuery) =>
      query?.groupBy === 'program' ? PROGRAM_LIST : TOOL_LIST,
    ),
    getLesson: jest.fn(),
    pinLesson: jest.fn().mockResolvedValue(L1),
    editLesson: jest.fn().mockResolvedValue(L1),
    deleteLesson: jest.fn().mockResolvedValue(undefined),
    pauseGroup: jest.fn().mockResolvedValue({ paused: true }),
    deleteGroup: jest.fn().mockResolvedValue({ paused: false }),
    getMode: jest.fn().mockResolvedValue({ agent_id: null, mode: 'off' }),
    setMode: jest.fn().mockResolvedValue({ agent_id: null, mode: 'on' }),
    getAgentMode: jest.fn().mockResolvedValue({ agent_id: 'A1', mode: 'off' }),
    setAgentMode: jest.fn().mockResolvedValue({ agent_id: 'A1', mode: 'shadow' }),
    startOver: jest.fn().mockResolvedValue(undefined),
    stats: jest.fn().mockResolvedValue(STATS),
  } satisfies Record<keyof BrainApi, jest.Mock>;
}

function renderPage(brain = makeBrain(), agents = [ATLAS, BOLT]) {
  const onUnauthorized = jest.fn();
  render(<BrainPage api={brain} agents={agents} onUnauthorized={onUnauthorized} />);
  return { brain, onUnauthorized };
}

const card = (name: RegExp): Promise<HTMLElement> => screen.findByRole('region', { name });
const dialog = (name: string): HTMLElement => screen.getByRole('dialog', { name });
const click = (el: HTMLElement) => act(async () => fireEvent.click(el));
const button = (root: HTMLElement, name: string) => within(root).getByRole('button', { name });

const tab = (name: string) => screen.getByRole('tab', { name });

describe('BrainPage tabs', () => {
  it('has Lessons, Agents and Advanced, with Lessons selected first', async () => {
    renderPage();
    await card(/Text of L1/);
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual([
      'Lessons',
      'Agents',
      'Advanced',
    ]);
    expect(tab('Lessons')).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('combobox', { name: 'Default brain mode' })).toBeNull();
  });

  it('shows the brain modes under Agents', async () => {
    renderPage();
    await card(/Text of L1/);
    await click(tab('Agents'));
    expect(screen.getByRole('combobox', { name: 'Default brain mode' })).toBeVisible();
    expect(screen.queryByRole('region', { name: /Text of L1/ })).toBeNull();
  });

  it('shows the thresholds and their change log under Advanced', async () => {
    const brain = {
      ...makeBrain(),
      thresholds: jest.fn().mockResolvedValue({ thresholds: [] }),
      lockThreshold: jest.fn(),
      unlockThreshold: jest.fn(),
      thresholdChanges: jest.fn().mockResolvedValue({ changes: [] }),
    };
    render(<BrainPage api={brain as never} agents={[]} onUnauthorized={jest.fn()} />);
    await screen.findByRole('region', { name: /Text of L1/ });
    await click(tab('Advanced'));
    expect(screen.getByRole('heading', { name: 'Learning thresholds' })).toBeVisible();
    expect(screen.getByText('Recent changes')).toBeVisible();
  });

  it('selects Lessons for a lesson link and keeps the focus', async () => {
    window.history.replaceState({}, '', '/settings/lessons#lesson-L2');
    Element.prototype.scrollIntoView = jest.fn();
    renderPage();
    expect(await screen.findByRole('heading', { name: /Text of L2/ })).toHaveFocus();
    expect(tab('Lessons')).toHaveAttribute('aria-selected', 'true');
    window.history.replaceState({}, '', '/');
  });
});

describe('BrainPage', () => {
  it('shows all lessons by default, scopes when selecting tool or program groups, and displays stats', async () => {
    renderPage();
    expect(await screen.findByRole('heading', { name: 'All lessons', level: 2 })).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Lessons', level: 1 })).toHaveFocus();
    const l1 = screen.getByRole('region', { name: /Text of L1/ });
    expect(within(l1).getByText('candidate')).toBeVisible();
    expect(within(l1).getByText(/Worked 4, failed 1/)).toBeVisible();
    expect(within(l1).getByText(/Seen in 5 tasks · Last used: 2026-03-05/)).toBeVisible();
    expect(
      within(screen.getByRole('region', { name: /Text of L2/ })).getByText('Pinned'),
    ).toBeVisible();
    expect(within(screen.getByLabelText('Lesson totals')).getByText('9')).toBeVisible();

    const sidebar = screen.getByRole('complementary', { name: 'Lesson groups' });
    fireEvent.click(within(sidebar).getByRole('button', { name: /^git/ }));
    expect(screen.getByRole('heading', { name: 'git', level: 2 })).toBeVisible();
    expect(screen.getByText('2 lessons, 8 worked, 2 failed, 80% success')).toBeVisible();
    expect(screen.queryByRole('region', { name: /Text of L3/ })).toBeNull();

    fireEvent.click(within(sidebar).getByRole('button', { name: /^Programs/ }));
    fireEvent.click(within(sidebar).getByRole('button', { name: /^pytest/ }));
    expect(screen.getByRole('heading', { name: 'pytest', level: 2 })).toBeVisible();
    expect(screen.getByRole('region', { name: /Text of L3/ })).toBeVisible();
    expect(screen.queryByRole('region', { name: /Text of L1/ })).toBeNull();
  });

  it('supports bulk selection and batched deletion of selected lessons', async () => {
    const { brain } = renderPage();
    await card(/Text of L1/);
    fireEvent.click(screen.getByRole('checkbox', { name: /Select lesson: Text of L1/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Select lesson: Text of L2/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete selected (2)' }));
    const confirm = dialog('Delete 2 lessons');
    expect(brain.deleteLesson).not.toHaveBeenCalled();
    await click(button(confirm, 'Delete 2 lessons'));
    expect(brain.deleteLesson).toHaveBeenCalledWith('L1');
    expect(brain.deleteLesson).toHaveBeenCalledWith('L2');
    expect(screen.getByText('Deleted 2 lessons.')).toBeVisible();
  });

  it('paginates large lesson sets and navigates to deep-linked lessons on later pages', async () => {
    const many = Array.from({ length: 30 }, (_, i) =>
      lesson(`L${String(i + 1).padStart(2, '0')}`, { worked: 30 - i }),
    );
    const brain = makeBrain();
    brain.listLessons.mockImplementation(async (q?: BrainLessonQuery) =>
      q?.groupBy === 'program'
        ? { groups: [], lessons: [] }
        : {
            groups: [{ group: GIT, lesson_count: 30, worked: 465, failed: 0, paused: false }],
            lessons: many,
          },
    );
    renderPage(brain);
    await screen.findByText('Showing 1–25 of 30');
    expect(screen.getByText('Page 1 of 2')).toBeVisible();
    expect(screen.queryByRole('region', { name: /Text of L30/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByText('Showing 26–30 of 30')).toBeVisible();
    expect(screen.getByRole('region', { name: /Text of L30/ })).toBeVisible();
  });

  it('fetches the lessons grouped by tool and by program', async () => {
    const { brain } = renderPage();
    await card(/Text of L1/);
    expect(brain.listLessons).toHaveBeenCalledWith({ groupBy: 'tool' });
    expect(brain.listLessons).toHaveBeenCalledWith({ groupBy: 'program' });
  });

  it('shows the provenance before pinning and pins only after confirming', async () => {
    const { brain } = renderPage();
    const l1 = await card(/Text of L1/);
    fireEvent.click(button(l1, 'Pin'));
    const confirm = within(l1).getByRole('group', { name: /Check the evidence/ });
    expect(confirm).toHaveFocus();
    expect(
      within(confirm).getByText(/Seen in 3 tasks\. First seen 2026-01-02\. Last seen 2026-03-04/),
    ).toBeVisible();
    expect(within(confirm).getByText(/Clean evidence/)).toBeVisible();
    expect(brain.pinLesson).not.toHaveBeenCalled();
    await click(button(confirm, 'Pin lesson'));
    expect(brain.pinLesson).toHaveBeenCalledWith('L1', true);
  });

  it('says when a lesson has taint only, and cancels without pinning', async () => {
    const { brain } = renderPage();
    const l3 = await card(/Text of L3/);
    fireEvent.click(button(l3, 'Pin'));
    const confirm = within(l3).getByRole('group', { name: /Check the evidence/ });
    expect(within(confirm).getByText(/Taint only/)).toBeVisible();
    fireEvent.click(button(l3, 'Cancel'));
    expect(within(l3).queryByRole('group')).toBeNull();
    expect(button(l3, 'Pin')).toHaveFocus();
    expect(brain.pinLesson).not.toHaveBeenCalled();
  });

  it('unpins a pinned lesson at once', async () => {
    const { brain } = renderPage();
    await click(button(await card(/Text of L2/), 'Unpin'));
    expect(brain.pinLesson).toHaveBeenCalledWith('L2', false);
  });

  it('saves an edit with the expected version and reports a stale one', async () => {
    const { brain } = renderPage();
    brain.editLesson.mockRejectedValueOnce(new ApiError(409, 'conflict', 'version_conflict'));
    const l1 = await card(/Text of L1/);
    fireEvent.click(button(l1, 'Edit'));
    const box = within(l1).getByLabelText('Lesson text');
    expect(box).toHaveValue('Text of L1');
    fireEvent.change(box, { target: { value: 'Better text' } });
    await click(button(l1, 'Save'));
    expect(brain.editLesson).toHaveBeenCalledWith('L1', {
      user_text: 'Better text',
      expected_version: 7,
    });
    expect(within(l1).getByRole('alert')).toHaveTextContent(CONFLICT_TEXT);
    brain.listLessons.mockClear();
    await click(button(l1, 'Reload'));
    expect(brain.listLessons).toHaveBeenCalledTimes(2);
    expect(within(l1).queryByLabelText('Lesson text')).toBeNull();
  });

  it('asks before deleting a lesson', async () => {
    const { brain } = renderPage();
    fireEvent.click(button(await card(/Text of L1/), 'Delete'));
    const confirm = dialog('Delete lesson');
    expect(button(confirm, 'Cancel')).toHaveFocus();
    expect(brain.deleteLesson).not.toHaveBeenCalled();
    await click(button(confirm, 'Delete'));
    expect(brain.deleteLesson).toHaveBeenCalledWith('L1');
    expect(screen.getByText('The lesson was deleted.')).toBeVisible();
  });

  it('asks before starting over, with an unticked box for the deletions', async () => {
    const { brain } = renderPage();
    await card(/Text of L1/);
    fireEvent.click(screen.getByRole('button', { name: 'Start over' }));
    const confirm = dialog('Start over');
    const tick = within(confirm).getByRole('checkbox', { name: 'Also forget my deletions' });
    expect(tick).not.toBeChecked();
    expect(brain.startOver).not.toHaveBeenCalled();
    fireEvent.click(tick);
    await click(button(confirm, 'Start over'));
    expect(brain.startOver).toHaveBeenCalledWith(true);
    expect(screen.getByText('The brain started over.')).toBeVisible();
  });

  it('starts over without the deletions when the box stays unticked', async () => {
    const { brain } = renderPage();
    await card(/Text of L1/);
    fireEvent.click(screen.getByRole('button', { name: 'Start over' }));
    await click(button(dialog('Start over'), 'Start over'));
    expect(brain.startOver).toHaveBeenCalledWith(false);
  });

  it('shows an error with retry when loading fails', async () => {
    const brain = makeBrain();
    brain.listLessons.mockRejectedValueOnce(new ApiError(500, 'unknown'));
    renderPage(brain);
    expect(await screen.findByText('Could not load the lessons.')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await card(/Text of L1/)).toBeVisible();
  });

  it('reports an expired session', async () => {
    const brain = makeBrain();
    brain.stats.mockRejectedValue(new ApiError(401, 'unauthorized'));
    const { onUnauthorized } = renderPage(brain);
    await screen.findByRole('heading', { name: 'Lessons', level: 1 });
    await act(async () => undefined);
    expect(onUnauthorized).toHaveBeenCalled();
  });
});

describe('Lessons page in the app', () => {
  afterEach(() => window.history.pushState({}, '', '/'));

  it('opens at /settings/lessons and goes back to the chat', async () => {
    window.history.pushState({}, '', '/settings/lessons');
    render(
      <App
        auth={makeAuth()}
        api={makeApi([ATLAS]) as never}
        stream={() => () => undefined}
        newId={() => 'N1'}
        brain={makeBrain()}
      />,
    );
    await card(/Text of L1/);
    fireEvent.click(screen.getByRole('link', { name: '← Chat' }));
    expect(screen.queryByRole('heading', { name: 'Lessons', level: 1 })).toBeNull();
    expect(window.location.pathname).toBe('/');
  });

  it('opens from the Settings page link', async () => {
    render(
      <App
        auth={makeAuth()}
        api={makeApi([ATLAS]) as never}
        stream={() => () => undefined}
        newId={() => 'N1'}
        brain={makeBrain()}
      />,
    );
    fireEvent.click(await screen.findByRole('button', { name: /Account menu for/ }));
    await click(screen.getByRole('menuitem', { name: 'Settings' }));
    fireEvent.click(
      within(await screen.findByRole('navigation', { name: 'Settings' })).getByRole('link', {
        name: 'Lessons',
      }),
    );
    await card(/Text of L1/);
    expect(window.location.pathname).toBe('/settings/lessons');
  });
});
