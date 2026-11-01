import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ApiError } from '../api';
import type { RoutineRunJson } from '../routinesApi';
import { RoutineRuns } from './RoutineRuns';
import type { StreamHandlers } from '../stream';
import { RoutinesSection } from './RoutinesSection';

const ROUTINE = {
  id: 'R1',
  agent_id: 'A1',
  name: 'Daily digest',
  kind: 'schedule' as const,
  cron: '0 9 * * *',
  timezone: 'Europe/Paris',
  event_filter: null,
  prompt: 'Do it',
  enabled: true,
  created_at: '2025-01-01T00:00:00Z',
  updated_at: '2025-01-01T00:00:00Z',
  version: 1,
  next_fire_at: null,
};
const DONE: RoutineRunJson = {
  task_id: 'T1',
  status: 'completed',
  started_at: '2025-06-08T07:00:00Z',
  finished_at: '2025-06-08T07:01:00Z',
  skipped: false,
  reason: null,
  thread_id: 'TH1',
};
const OVERLAP: RoutineRunJson = {
  task_id: null,
  status: 'skipped',
  started_at: '2025-06-07T07:00:00Z',
  finished_at: null,
  skipped: true,
  reason: 'overlap',
  thread_id: null,
};
const CAPPED: RoutineRunJson = {
  ...OVERLAP,
  reason: 'cap_user',
  started_at: '2025-06-06T07:00:00Z',
};
const CAPPED_ROUTINE: RoutineRunJson = {
  ...OVERLAP,
  reason: 'cap_routine',
  started_at: '2025-06-05T07:00:00Z',
};

function makeApi() {
  return {
    listRoutines: jest.fn(),
    listAllRoutines: jest.fn().mockResolvedValue([ROUTINE]),
    setRoutineEnabled: jest.fn(),
    deleteRoutine: jest.fn(),
    listRoutineRuns: jest.fn().mockResolvedValue({ runs: [], nextAfter: null }),
  };
}

async function openHistory(api = makeApi(), onOpenThread?: (id: string) => void) {
  const onUnauthorized = jest.fn();
  render(
    <RoutinesSection
      api={api as never}
      agent={{ id: 'A1', handle: 'atlas', status: 'active' }}
      onUnauthorized={onUnauthorized}
      onOpenThread={onOpenThread}
    />,
  );
  const button = await screen.findByRole('button', { name: 'Run history' });
  fireEvent.click(button);
  return { api, button, onUnauthorized };
}

describe('run history', () => {
  it('is collapsed until opened and fetches the first page of 20 once', async () => {
    const api = makeApi();
    render(
      <RoutinesSection
        api={api as never}
        agent={{ id: 'A1', handle: 'atlas', status: 'active' }}
        onUnauthorized={jest.fn()}
      />,
    );
    const button = await screen.findByRole('button', { name: 'Run history' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(api.listRoutineRuns).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(await screen.findByText('No runs yet.')).toBeInTheDocument();
    expect(api.listRoutineRuns).toHaveBeenCalledWith('R1', { after: undefined, limit: 20 });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(api.listRoutineRuns).toHaveBeenCalledTimes(1);
  });

  it('shows times, statuses, skip reasons and an Open conversation link', async () => {
    const api = makeApi();
    api.listRoutineRuns.mockResolvedValue({
      runs: [DONE, OVERLAP, CAPPED, CAPPED_ROUTINE],
      nextAfter: null,
    });
    await openHistory(api);
    expect(await screen.findByText('Completed')).toBeInTheDocument();
    expect(screen.getByText('Skipped: previous run still going')).toBeInTheDocument();
    expect(screen.getAllByText('Skipped: run limit reached')).toHaveLength(2);
    expect(screen.getByText('Sun 8 Jun, 09:00')).toBeInTheDocument();
    const links = screen.getAllByRole('link', { name: 'Open conversation' });
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveAttribute('href', '?thread=TH1');
    expect(screen.queryByRole('button', { name: 'Show more' })).not.toBeInTheDocument();
  });

  it('opens the conversation through onOpenThread when given', async () => {
    const api = makeApi();
    api.listRoutineRuns.mockResolvedValue({ runs: [DONE], nextAfter: null });
    const onOpenThread = jest.fn();
    await openHistory(api, onOpenThread);
    fireEvent.click(await screen.findByRole('button', { name: 'Open conversation' }));
    expect(onOpenThread).toHaveBeenCalledWith('TH1');
    expect(screen.queryByRole('link', { name: 'Open conversation' })).not.toBeInTheDocument();
  });

  it('appends the next page with Show more', async () => {
    const api = makeApi();
    api.listRoutineRuns
      .mockResolvedValueOnce({ runs: [DONE], nextAfter: 'T1' })
      .mockResolvedValueOnce({ runs: [OVERLAP], nextAfter: null });
    await openHistory(api);
    fireEvent.click(await screen.findByRole('button', { name: 'Show more' }));
    expect(await screen.findByText('Skipped: previous run still going')).toBeInTheDocument();
    expect(api.listRoutineRuns).toHaveBeenLastCalledWith('R1', { after: 'T1', limit: 20 });
    expect(screen.getByText('Completed')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Show more' })).not.toBeInTheDocument();
  });

  it('shows an error with Retry', async () => {
    const api = makeApi();
    api.listRoutineRuns
      .mockRejectedValueOnce(new ApiError(500, 'unknown'))
      .mockResolvedValueOnce({ runs: [DONE], nextAfter: null });
    await openHistory(api);
    const alert = await screen.findByText("Couldn't load runs.");
    fireEvent.click(
      within(alert.parentElement as HTMLElement).getByRole('button', { name: 'Retry' }),
    );
    expect(await screen.findByText('Completed')).toBeInTheDocument();
  });

  it('signs out on 401', async () => {
    const api = makeApi();
    api.listRoutineRuns.mockRejectedValue(new ApiError(401, 'unauthorized'));
    const { onUnauthorized } = await openHistory(api);
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalled());
  });
});

describe('RoutineRuns alone', () => {
  it('renders the loading state before the first page', async () => {
    const api = makeApi();
    render(<RoutineRuns api={api} routine={ROUTINE} onUnauthorized={jest.fn()} />);
    expect(screen.getByText('Loading runs…')).toHaveAttribute('aria-busy', 'true');
    await screen.findByText('No runs yet.');
  });
});

describe('run history live updates', () => {
  async function openLive(first: RoutineRunJson[]) {
    const api = makeApi();
    api.listRoutineRuns.mockResolvedValue({ runs: first, nextAfter: null });
    const handlers: StreamHandlers[] = [];
    render(
      <RoutinesSection
        api={api as never}
        agent={{ id: 'A1', handle: 'atlas', status: 'active' }}
        onUnauthorized={jest.fn()}
        stream={(h) => {
          handlers.push(h);
          return jest.fn();
        }}
      />,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Run history' }));
    await waitFor(() => expect(screen.queryByText('Loading runs…')).not.toBeInTheDocument());
    const emit = (type: string, payload: Record<string, unknown>, task_id: string | null = null) =>
      act(() =>
        handlers.forEach((h) => h.onEvent({ id: 'E', type, agent_id: 'A1', task_id, payload })),
      );
    return { api, emit };
  }

  it('reloads the first page quietly when the routine fires', async () => {
    const { api, emit } = await openLive([]);
    api.listRoutineRuns.mockResolvedValue({ runs: [DONE], nextAfter: null });
    await emit('trigger.fired', { agentId: 'A1', routineId: 'R1', taskId: 'T9' }, 'T9');
    expect(await screen.findByText('Completed')).toBeInTheDocument();
    expect(api.listRoutineRuns).toHaveBeenCalledTimes(2);
  });

  it('reloads when a skipped fire carries the routine id', async () => {
    const { api, emit } = await openLive([]);
    await emit('routine.run.skipped', { routineId: 'R1', reason: 'overlap' });
    await waitFor(() => expect(api.listRoutineRuns).toHaveBeenCalledTimes(2));
    expect(screen.queryByText('Loading runs…')).not.toBeInTheDocument();
  });

  it('reloads when a task of a loaded run completes', async () => {
    const { api, emit } = await openLive([{ ...DONE, status: 'running' }]);
    await emit('task.completed', { taskId: 'T1' }, 'T1');
    await waitFor(() => expect(api.listRoutineRuns).toHaveBeenCalledTimes(2));
  });

  it('ignores the completion of a task no routine started', async () => {
    const { api, emit } = await openLive([DONE]);
    await emit('task.completed', { taskId: 'OTHER' }, 'OTHER');
    expect(api.listRoutineRuns).toHaveBeenCalledTimes(1);
  });
});
