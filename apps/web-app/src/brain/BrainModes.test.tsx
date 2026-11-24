import type { BrainLessonList } from '@magnet/api-contract';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { ApiError, type Agent } from '../api';
import { BrainPage } from './BrainPage';
import type { BrainApi } from './brainApi';

const ATLAS: Agent = { id: 'A1', handle: '@atlas', status: 'active' };
const BOLT: Agent = { id: 'A2', handle: '@bolt', status: 'active' };
const EMPTY: BrainLessonList = { groups: [], lessons: [] };
const STATS = {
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
    listLessons: jest.fn().mockResolvedValue(EMPTY),
    getLesson: jest.fn(),
    pinLesson: jest.fn(),
    editLesson: jest.fn(),
    deleteLesson: jest.fn(),
    pauseGroup: jest.fn(),
    deleteGroup: jest.fn(),
    getMode: jest.fn().mockResolvedValue({ agent_id: null, mode: 'off' }),
    setMode: jest.fn().mockResolvedValue({ agent_id: null, mode: 'on' }),
    getAgentMode: jest.fn().mockResolvedValue({ agent_id: 'A1', mode: 'on' }),
    setAgentMode: jest.fn().mockResolvedValue({ agent_id: 'A1', mode: 'shadow' }),
    startOver: jest.fn(),
    stats: jest.fn().mockResolvedValue(STATS),
  } satisfies Record<keyof BrainApi, jest.Mock>;
}

const change = (el: HTMLElement, value: string) =>
  act(async () => fireEvent.change(el, { target: { value } }));

const openTab = async (name: string): Promise<void> => {
  const tab = await screen.findByRole('tab', { name });
  await act(async () => fireEvent.click(tab));
};

describe('Brain modes', () => {
  it('defaults to off when nothing is stored, and per agent follows the default', async () => {
    const brain = makeBrain();
    brain.getAgentMode.mockImplementation(async (id: string) => {
      if (id === 'A2') throw new ApiError(404, 'not_found');
      return { agent_id: id, mode: 'on' };
    });
    brain.getMode.mockRejectedValue(new ApiError(404, 'not_found'));
    render(<BrainPage api={brain} agents={[ATLAS, BOLT]} onUnauthorized={jest.fn()} />);
    await openTab('Agents');
    expect(await screen.findByLabelText('Default brain mode')).toHaveValue('off');
    expect(screen.getByLabelText('Brain mode for @atlas')).toHaveValue('on');
    expect(screen.getByLabelText('Brain mode for @bolt')).toHaveValue('off');
  });

  it('saves a change for one agent and for the default', async () => {
    const brain = makeBrain();
    render(<BrainPage api={brain} agents={[ATLAS]} onUnauthorized={jest.fn()} />);
    await openTab('Agents');
    await change(await screen.findByLabelText('Brain mode for @atlas'), 'shadow');
    expect(brain.setAgentMode).toHaveBeenCalledWith('A1', 'shadow');
    expect(screen.getByText('The brain mode was saved.')).toBeVisible();
    await change(screen.getByLabelText('Default brain mode'), 'on');
    expect(brain.setMode).toHaveBeenCalledWith('on');
  });

  it('shows the totals only when a brain mode is on', async () => {
    const brain = makeBrain();
    const { unmount } = render(<BrainPage api={brain} agents={[]} onUnauthorized={jest.fn()} />);
    await openTab('Agents');
    await screen.findByLabelText('Default brain mode');
    expect(screen.queryByText('Failures avoided: 4')).toBeNull();
    unmount();
    brain.getMode.mockResolvedValue({ agent_id: null, mode: 'on' });
    render(<BrainPage api={brain} agents={[]} onUnauthorized={jest.fn()} />);
    await openTab('Agents');
    expect(await screen.findByText('Failures avoided: 4')).toBeVisible();
    expect(screen.getByText('Time saved: 1 h 5 m')).toBeVisible();
  });

  it('shows a notice above the selects only when lessons are off on the server', async () => {
    const brain = makeBrain();
    brain.stats.mockResolvedValue({ ...STATS, job_enabled: false });
    const { unmount } = render(<BrainPage api={brain} agents={[]} onUnauthorized={jest.fn()} />);
    await openTab('Agents');
    const notice = await screen.findByText(/^Lessons are turned off on this server/);
    expect(notice).toHaveAttribute('role', 'status');
    expect(notice).toHaveTextContent(
      'Lessons are turned off on this server, so no lessons are learned yet. Your settings are saved and take effect when the server turns lessons on.',
    );
    expect(notice.compareDocumentPosition(screen.getByLabelText('Default brain mode'))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(screen.getByLabelText('Default brain mode')).toBeEnabled();
    unmount();
    for (const job_enabled of [true, undefined]) {
      brain.stats.mockResolvedValue({ ...STATS, job_enabled });
      const view = render(<BrainPage api={brain} agents={[]} onUnauthorized={jest.fn()} />);
      await openTab('Agents');
      await screen.findByLabelText('Default brain mode');
      expect(screen.queryByText(/Lessons are turned off on this server/)).toBeNull();
      view.unmount();
    }
  });

  it('shows the totals when only one agent is on', async () => {
    render(<BrainPage api={makeBrain()} agents={[ATLAS]} onUnauthorized={jest.fn()} />);
    await openTab('Agents');
    expect(await screen.findByText('Failures avoided: 4')).toBeVisible();
  });

  it('shows the three stats in a strip under the description', async () => {
    render(<BrainPage api={makeBrain()} agents={[]} onUnauthorized={jest.fn()} />);
    const strip = await screen.findByLabelText('Lesson totals');
    const text = (label: string) => within(strip).getByText(label).previousElementSibling;
    expect(text('Lessons')).toHaveTextContent('3');
    expect(text('Archived')).toHaveTextContent('0');
    expect(text('Would have been served in shadow mode')).toHaveTextContent('9');
  });
});
