import type { BrainThreshold, BrainThresholdChange } from '@magnet/api-contract';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { ApiError } from '../api';
import { BrainPage } from './BrainPage';

const STATS = {
  lessons_by_state: { candidate: 0, active: 0, strong: 0, archived: 0, deleted: 0 },
  shadow_would_have_served: 0,
  recoveries_scored: 0,
  matched_own_recovery: 0,
};
const ACTIVATION: BrainThreshold = {
  name: 'activationTasks',
  value: 3,
  floor: 2,
  ceiling: 8,
  locked: false,
  default_value: 3,
  reason: 'default',
  updated_at: null,
};
const STRONG: BrainThreshold = {
  ...ACTIVATION,
  name: 'strongRuns',
  value: 5,
  floor: 4,
  ceiling: 12,
  locked: true,
  updated_at: '2026-11-01T10:00:00Z',
};
const CHANGE: BrainThresholdChange = {
  id: 'c1',
  name: 'activationTasks',
  old_value: 2,
  new_value: 3,
  reason: 'too many false lessons',
  kind: 'tuned',
  at: '2026-11-02T10:00:00Z',
};

function makeBrain() {
  return {
    listLessons: jest.fn().mockResolvedValue({ groups: [], lessons: [] }),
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
    thresholds: jest.fn().mockResolvedValue({ thresholds: [ACTIVATION, STRONG] }),
    lockThreshold: jest.fn().mockResolvedValue({ ...ACTIVATION, locked: true }),
    unlockThreshold: jest.fn().mockResolvedValue({ ...STRONG, locked: false }),
    thresholdChanges: jest.fn().mockResolvedValue({ changes: [CHANGE] }),
  };
}

const show = (brain: object) =>
  render(<BrainPage api={brain as never} agents={[]} onUnauthorized={jest.fn()} />);
const click = (el: HTMLElement) => act(async () => fireEvent.click(el));
const type = (el: HTMLElement, value: string) =>
  act(async () => fireEvent.change(el, { target: { value } }));

const openTab = async (name: string): Promise<void> => {
  const tab = await screen.findByRole('tab', { name });
  await act(async () => fireEvent.click(tab));
};

describe('Brain thresholds', () => {
  it('names the table and heading Learning thresholds', async () => {
    show(makeBrain());
    await openTab('Advanced');
    expect(await screen.findByRole('heading', { name: 'Learning thresholds' })).toBeVisible();
    expect(screen.getByRole('table', { name: 'Learning thresholds' })).toBeVisible();
  });

  it('scrolls the table sideways so Ceiling and Action are not clipped', async () => {
    show(makeBrain());
    await openTab('Advanced');
    const table = await screen.findByRole('table', { name: 'Learning thresholds' });
    expect(table.parentElement).toHaveClass('settings-table-scroll');
  });

  it('lets keyboard users focus the scroll area, named as a region', async () => {
    show(makeBrain());
    await openTab('Advanced');
    const region = await screen.findByRole('region', { name: 'Learning thresholds table' });
    expect(region).toHaveAttribute('tabindex', '0');
    expect(region).toContainElement(screen.getByRole('table', { name: 'Learning thresholds' }));
  });

  it('says No thresholds learned yet. when there are none', async () => {
    const brain = makeBrain();
    brain.thresholds.mockResolvedValue({ thresholds: [] });
    show(brain);
    await openTab('Advanced');
    expect(await screen.findByText('No thresholds learned yet.')).toBeVisible();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('lists each setting with its value, floor and ceiling', async () => {
    show(makeBrain());
    await openTab('Advanced');
    const row = (await screen.findByText('Separate tasks before a lesson is used')).closest('tr');
    expect(
      within(row as HTMLElement)
        .getAllByRole('cell')
        .map((c) => c.textContent),
    ).toEqual(expect.arrayContaining(['3', '2', '8']));
    expect(
      screen.getByRole('button', { name: 'Lock Successful runs before a lesson is strong' }),
    ).toHaveAttribute('aria-pressed', 'true');
  });

  it('locks at the typed value, defaulting to the current one', async () => {
    const brain = makeBrain();
    show(brain);
    await openTab('Advanced');
    await click(await screen.findByRole('button', { name: /^Lock Separate tasks/ }));
    const input = screen.getByLabelText(/Lock value for Separate tasks/);
    expect(input).toHaveValue(3);
    await type(input, '5');
    await click(screen.getByRole('button', { name: /^Save lock for Separate tasks/ }));
    expect(brain.lockThreshold).toHaveBeenCalledWith('activationTasks', 5);
    expect(brain.thresholds).toHaveBeenCalledTimes(2);
  });

  it('shows the API error text inline when the value is out of the band', async () => {
    const brain = makeBrain();
    brain.lockThreshold.mockRejectedValue(
      new ApiError(400, 'validation', 'invalid_body', {
        code: 'invalid_body',
        message: 'value 99 is outside 2..8',
      }),
    );
    show(brain);
    await openTab('Advanced');
    await click(await screen.findByRole('button', { name: /^Lock Separate tasks/ }));
    await type(screen.getByLabelText(/Lock value for Separate tasks/), '99');
    await click(screen.getByRole('button', { name: /^Save lock for Separate tasks/ }));
    expect(await screen.findByText('value 99 is outside 2..8')).toBeVisible();
  });

  it('unlocks a locked setting', async () => {
    const brain = makeBrain();
    show(brain);
    await openTab('Advanced');
    await click(await screen.findByRole('button', { name: /^Lock Successful runs/ }));
    expect(brain.unlockThreshold).toHaveBeenCalledWith('strongRuns');
  });

  it('lists recent changes with old and new value, reason and time', async () => {
    const brain = makeBrain();
    show(brain);
    await openTab('Advanced');
    const summary = await screen.findByText('Recent changes');
    expect(brain.thresholdChanges).toHaveBeenCalledWith(expect.any(Number));
    await click(summary);
    expect(screen.getByText(/2 → 3/)).toBeVisible();
    expect(screen.getByText(/too many false lessons/)).toBeVisible();
  });

  it('is hidden when the api has no threshold calls', async () => {
    const { thresholds, lockThreshold, unlockThreshold, thresholdChanges, ...rest } = makeBrain();
    void [thresholds, lockThreshold, unlockThreshold, thresholdChanges];
    show(rest);
    await openTab('Advanced');
    expect(screen.queryByText('Recent changes')).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('keeps the page when the thresholds fail to load', async () => {
    const brain = makeBrain();
    brain.thresholds.mockRejectedValue(new ApiError(503, 'unknown'));
    show(brain);
    await openTab('Advanced');
    expect(screen.queryByRole('table')).toBeNull();
  });
});
