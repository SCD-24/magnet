import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ApiError, type Agent } from '../api';
import type { RoutineJson } from '../routinesApi';
import { RoutinesSection, SHOW_ROUTINE_CREATE } from './RoutinesSection';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active' };
const BASE = {
  agent_id: 'A1',
  event_filter: null,
  prompt: 'Do it',
  created_at: '2025-01-01T00:00:00Z',
  updated_at: '2025-01-01T00:00:00Z',
};
const DAILY: RoutineJson = {
  ...BASE,
  id: 'R1',
  name: 'Daily digest',
  kind: 'schedule',
  cron: '0 9 * * *',
  timezone: 'Europe/Paris',
  enabled: true,
  version: 1,
  next_fire_at: '2025-06-09T07:00:00Z',
};
const EVENTFUL: RoutineJson = {
  ...BASE,
  id: 'R2',
  name: 'On mail',
  kind: 'event',
  cron: null,
  event_filter: { type: 'mail' },
  timezone: 'UTC',
  enabled: true,
  version: 1,
  next_fire_at: null,
};
const PAUSED: RoutineJson = {
  ...DAILY,
  id: 'R3',
  name: 'Weekly review',
  cron: '0 8 * * 1',
  enabled: false,
  next_fire_at: null,
};

function makeApi(routines: RoutineJson[] = [DAILY, EVENTFUL, PAUSED]) {
  return {
    listRoutines: jest.fn(),
    listAllRoutines: jest.fn().mockResolvedValue(routines),
    setRoutineEnabled: jest.fn(),
    deleteRoutine: jest.fn().mockResolvedValue(undefined),
    listRoutineRuns: jest.fn().mockResolvedValue({ runs: [], nextAfter: null }),
  };
}

function setup(api = makeApi()) {
  const onUnauthorized = jest.fn();
  render(<RoutinesSection api={api as never} agent={ATLAS} onUnauthorized={onUnauthorized} />);
  return { api, onUnauthorized };
}

const loaded = () => screen.findByText('Daily digest');
const rowOf = (name: string) => screen.getByText(name).closest('li') as HTMLElement;
const switchOf = (name: string) => screen.getByRole('switch', { name: `Enable ${name}` });

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('RoutinesSection list', () => {
  it('is a Routines region with the hidden create button off', async () => {
    setup();
    expect(screen.getByRole('region', { name: 'Routines' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Routines', level: 3 })).toBeInTheDocument();
    expect(SHOW_ROUTINE_CREATE).toBe(false);
    expect(screen.queryByRole('button', { name: 'New routine' })).not.toBeInTheDocument();
    await loaded();
  });

  it('shows a busy loading state first', async () => {
    setup();
    const text = screen.getByText('Loading routines…');
    expect(text.parentElement).toHaveAttribute('aria-busy', 'true');
    await loaded();
  });

  it('renders rows with schedule, next fire in the routine timezone and paused state', async () => {
    const { api } = setup();
    await loaded();
    expect(api.listAllRoutines).toHaveBeenCalledWith('A1');
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
    expect(within(rowOf('Daily digest')).getByText('Every day at 09:00')).toBeInTheDocument();
    expect(
      within(rowOf('Daily digest')).getByText('Next Mon 9 Jun, 09:00 (Europe/Paris)'),
    ).toBeInTheDocument();
    expect(within(rowOf('On mail')).getByText('Runs on events')).toBeInTheDocument();
    expect(within(rowOf('On mail')).queryByText(/^Next/)).not.toBeInTheDocument();
    expect(within(rowOf('Weekly review')).getByText('Paused')).toBeInTheDocument();
    expect(within(rowOf('Weekly review')).getByText('Every Monday at 08:00')).toBeInTheDocument();
    expect(switchOf('Daily digest')).toHaveAttribute('aria-checked', 'true');
    expect(switchOf('Weekly review')).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByRole('status')).toHaveTextContent('3 routines loaded.');
  });

  it('shows the empty state', async () => {
    setup(makeApi([]));
    expect(await screen.findByText('No routines yet.')).toBeInTheDocument();
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
  });

  it('shows an error with Retry that reloads', async () => {
    const api = makeApi();
    api.listAllRoutines.mockRejectedValueOnce(new ApiError(500, 'unknown'));
    setup(api);
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load routines.");
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await loaded();
    expect(api.listAllRoutines).toHaveBeenCalledTimes(2);
  });

  it('signs out on 401', async () => {
    const api = makeApi();
    api.listAllRoutines.mockRejectedValue(new ApiError(401, 'unauthorized'));
    const { onUnauthorized } = setup(api);
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalled());
  });
});

describe('RoutinesSection switch', () => {
  it('is a native button operable by keyboard', async () => {
    setup();
    await loaded();
    expect(switchOf('Daily digest').tagName).toBe('BUTTON');
  });

  it('flips optimistically, disables while in flight and applies the response', async () => {
    const api = makeApi();
    const call = deferred<RoutineJson>();
    api.setRoutineEnabled.mockReturnValue(call.promise);
    setup(api);
    await loaded();
    fireEvent.click(switchOf('Daily digest'));
    expect(switchOf('Daily digest')).toHaveAttribute('aria-checked', 'false');
    expect(switchOf('Daily digest')).toBeDisabled();
    expect(api.setRoutineEnabled).toHaveBeenCalledWith('R1', false, 1);
    call.resolve({ ...DAILY, enabled: false, version: 2, next_fire_at: null });
    await waitFor(() => expect(switchOf('Daily digest')).toBeEnabled());
    expect(within(rowOf('Daily digest')).getByText('Paused')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Daily digest paused');
  });

  it('sends the new version on the next toggle and announces resume', async () => {
    const api = makeApi();
    api.setRoutineEnabled
      .mockResolvedValueOnce({ ...DAILY, enabled: false, version: 2, next_fire_at: null })
      .mockResolvedValueOnce({ ...DAILY, version: 3 });
    setup(api);
    await loaded();
    fireEvent.click(switchOf('Daily digest'));
    await waitFor(() => expect(switchOf('Daily digest')).toBeEnabled());
    fireEvent.click(switchOf('Daily digest'));
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent('Daily digest resumed'),
    );
    expect(api.setRoutineEnabled).toHaveBeenLastCalledWith('R1', true, 2);
  });

  it('refetches and explains on a version conflict', async () => {
    const api = makeApi();
    api.setRoutineEnabled.mockRejectedValue(new ApiError(409, 'conflict', 'version_conflict'));
    setup(api);
    await loaded();
    api.listAllRoutines.mockResolvedValue([{ ...DAILY, enabled: false, version: 5 }]);
    fireEvent.click(switchOf('Daily digest'));
    expect(await within(rowOf('Daily digest')).findByRole('alert')).toHaveTextContent(
      'This routine was changed elsewhere. Showing the latest.',
    );
    expect(api.listAllRoutines).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(switchOf('Daily digest')).toHaveAttribute('aria-checked', 'false'));
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
  });

  it('reverts and shows an inline error on a server failure', async () => {
    const api = makeApi();
    api.setRoutineEnabled.mockRejectedValue(new ApiError(500, 'unknown'));
    setup(api);
    await loaded();
    fireEvent.click(switchOf('Daily digest'));
    expect(await within(rowOf('Daily digest')).findByRole('alert')).toHaveTextContent(
      "Couldn't update Daily digest. Try again.",
    );
    expect(switchOf('Daily digest')).toHaveAttribute('aria-checked', 'true');
    expect(switchOf('Daily digest')).toBeEnabled();
    expect(api.listAllRoutines).toHaveBeenCalledTimes(1);
  });

  it('signs out and reverts on 401', async () => {
    const api = makeApi();
    api.setRoutineEnabled.mockRejectedValue(new ApiError(401, 'unauthorized'));
    const { onUnauthorized } = setup(api);
    await loaded();
    fireEvent.click(switchOf('Daily digest'));
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalled());
    await waitFor(() => expect(switchOf('Daily digest')).toBeEnabled());
    expect(switchOf('Daily digest')).toHaveAttribute('aria-checked', 'true');
  });
});

describe('RoutinesSection delete', () => {
  const trigger = (name: string) => within(rowOf(name)).getByRole('button', { name: 'Delete' });

  it('confirms inline, focuses Cancel and returns focus to Delete on cancel', async () => {
    const { api } = setup();
    await loaded();
    fireEvent.click(trigger('Daily digest'));
    const group = screen.getByRole('group', { name: 'Delete Daily digest?' });
    expect(within(group).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    fireEvent.click(within(group).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('group')).not.toBeInTheDocument();
    expect(trigger('Daily digest')).toHaveFocus();
    expect(api.deleteRoutine).not.toHaveBeenCalled();
  });

  it('removes the row after success, announces it and focuses the heading', async () => {
    const { api } = setup();
    await loaded();
    fireEvent.click(trigger('Daily digest'));
    fireEvent.click(within(screen.getByRole('group')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.queryByText('Daily digest')).not.toBeInTheDocument());
    expect(api.deleteRoutine).toHaveBeenCalledWith('R1');
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(screen.getByRole('status')).toHaveTextContent('Daily digest deleted');
    expect(screen.getByRole('heading', { name: 'Routines' })).toHaveFocus();
  });

  it('treats 404 as success', async () => {
    const api = makeApi();
    api.deleteRoutine.mockRejectedValue(new ApiError(404, 'not_found'));
    setup(api);
    await loaded();
    fireEvent.click(trigger('Daily digest'));
    fireEvent.click(within(screen.getByRole('group')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.queryByText('Daily digest')).not.toBeInTheDocument());
  });

  it('keeps the row and shows an error on failure', async () => {
    const api = makeApi();
    api.deleteRoutine.mockRejectedValue(new ApiError(500, 'unknown'));
    setup(api);
    await loaded();
    fireEvent.click(trigger('Daily digest'));
    fireEvent.click(within(screen.getByRole('group')).getByRole('button', { name: 'Delete' }));
    expect(await within(rowOf('Daily digest')).findByRole('alert')).toHaveTextContent(
      "Couldn't delete Daily digest. Try again.",
    );
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
    expect(screen.queryByRole('group')).not.toBeInTheDocument();
    expect(trigger('Daily digest')).toHaveFocus();
  });

  it('signs out on 401', async () => {
    const api = makeApi();
    api.deleteRoutine.mockRejectedValue(new ApiError(401, 'unauthorized'));
    const { onUnauthorized } = setup(api);
    await loaded();
    fireEvent.click(trigger('Daily digest'));
    fireEvent.click(within(screen.getByRole('group')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalled());
  });
});
