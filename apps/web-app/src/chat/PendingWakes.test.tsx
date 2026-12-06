import { act, fireEvent, render, screen } from '@testing-library/react';
import { ApiError, type Agent, type Api } from '../api';
import type { ComputerAccess, ComputerApi, PendingWake } from '../computerApi';
import type { StreamHandlers } from '../stream';
import { Conversation } from './Conversation';
import { PendingWakes } from './PendingWakes';

const DEADLINE = Date.UTC(2026, 0, 1, 15, 40) / 1000;
const MINUTE_MS = 60_000;
/** Two and a half minutes before the deadline. */
const BEFORE_DEADLINE = DEADLINE * 1000 - 2.5 * MINUTE_MS;
const deadlineLabel = new Date(DEADLINE * 1000).toLocaleTimeString(undefined, {
  hour: 'numeric',
  minute: '2-digit',
});

const PROGRAM: PendingWake = {
  id: 'w1',
  agent_id: 'a1',
  kind: 'program',
  program_name: 'make',
  note: '<b>check the build</b>',
  deadline_at: DEADLINE,
  created_at: DEADLINE - 60,
};
const TIMER: PendingWake = { ...PROGRAM, id: 'w2', kind: 'timer', program_name: '', note: '' };

let visibility: DocumentVisibilityState = 'visible';

beforeEach(() => {
  jest.useFakeTimers({ now: BEFORE_DEADLINE });
  visibility = 'visible';
  jest.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const flush = () => act(async () => undefined);
const advance = (ms: number) =>
  act(async () => {
    jest.advanceTimersByTime(ms);
  });
const show = (state: DocumentVisibilityState) =>
  act(async () => {
    visibility = state;
    document.dispatchEvent(new Event('visibilitychange'));
  });
const focusWindow = () =>
  act(async () => {
    window.dispatchEvent(new Event('focus'));
  });

function setup(first: PendingWake[]) {
  let next = first;
  const listWakes = jest.fn(async () => next);
  const cancelWake = jest.fn(async () => undefined);
  const api = { listWakes, cancelWake } as unknown as ComputerApi;
  const props = { api, agentId: 'a1', agentHandle: '@atlas', onUnauthorized: jest.fn() };
  const view = render(<PendingWakes {...props} refreshKey={false} />);
  return {
    listWakes,
    cancelWake,
    props,
    unmount: view.unmount,
    serve: (value: PendingWake[]) => {
      next = value;
    },
    rerender: (key: boolean) => view.rerender(<PendingWakes {...props} refreshKey={key} />),
  };
}

it('renders a program wake and a timer wake, the note as plain text', async () => {
  setup([PROGRAM, TIMER]);
  expect(
    await screen.findByText(`Waiting until make exits or ${deadlineLabel}`, { exact: false }),
  ).toBeInTheDocument();
  expect(screen.getByText(`Waiting until ${deadlineLabel}`)).toBeInTheDocument();
  expect(screen.getByText('<b>check the build</b>', { exact: false })).toBeInTheDocument();
  expect(document.querySelector('b')).toBeNull();
});

it('renders nothing without pending wakes', async () => {
  const { listWakes } = setup([]);
  await act(async () => undefined);
  expect(listWakes).toHaveBeenCalledWith('a1');
  expect(screen.queryByRole('button')).toBeNull();
});

it('cancels through the API from a named, focusable button, then reads again', async () => {
  const { cancelWake, listWakes, serve } = setup([TIMER]);
  const button = await screen.findByRole('button', { name: `Cancel wait until ${deadlineLabel}` });
  button.focus();
  expect(button).toHaveFocus();
  serve([]);
  fireEvent.click(button);
  await act(async () => undefined);
  expect(cancelWake).toHaveBeenCalledWith('w2');
  expect(listWakes).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('button')).toBeNull();
});

it('shows a short inline error when the cancel fails', async () => {
  const { cancelWake } = setup([TIMER]);
  cancelWake.mockRejectedValueOnce(new ApiError(503, 'unknown'));
  fireEvent.click(await screen.findByRole('button', { name: /Cancel wait/ }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not cancel. Try again.');
});

it('reads again when the refresh key changes (a task started or ended)', async () => {
  const { listWakes, rerender, serve } = setup([TIMER]);
  await screen.findByRole('button');
  serve([]);
  rerender(true);
  await act(async () => undefined);
  expect(listWakes).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('button')).toBeNull();
});

it('signs out on a 401', async () => {
  const { listWakes, props } = setup([]);
  await act(async () => undefined);
  listWakes.mockRejectedValueOnce(new ApiError(401, 'unauthorized'));
  render(<PendingWakes {...props} refreshKey />);
  await act(async () => undefined);
  expect(props.onUnauthorized).toHaveBeenCalled();
});

const OVERDUE = `Overdue since ${deadlineLabel}`;
const HOUR = 3600;
/** A hold by a running task created an hour before the deadline. */
const HELD_BY_RUNNING = {
  task_id: 't1',
  task_status: 'running',
  task_since: DEADLINE - HOUR,
  held_secs: 60,
  stale: false,
};
const taskLabel = new Date((DEADLINE - HOUR) * 1000).toLocaleTimeString(undefined, {
  hour: 'numeric',
  minute: '2-digit',
});

it('shows an overdue timer wake as a notice, with a truthful Cancel name', async () => {
  jest.setSystemTime(DEADLINE * 1000);
  setup([TIMER]);
  await flush();
  const line = screen.getByText(OVERDUE).parentElement;
  expect(line).toHaveClass('status-snapshot');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(
    screen.getByRole('button', { name: `Cancel overdue wake due since ${deadlineLabel}` }),
  ).toBeInTheDocument();
});

it('shows an overdue program wake as timed out, never as running, the note cut short', async () => {
  jest.setSystemTime(DEADLINE * 1000 + MINUTE_MS);
  setup([{ ...PROGRAM, note: 'n'.repeat(100) }]);
  await flush();
  expect(
    screen.getByText(`Wait on make timed out at ${deadlineLabel}`, { exact: false }),
  ).toBeInTheDocument();
  expect(screen.queryByText(/still running/)).toBeNull();
  expect(screen.queryByText(/waiting for/)).toBeNull();
  expect(screen.getByText(`${'n'.repeat(79)}…`, { exact: false })).toBeInTheDocument();
});

it('says what a due wake waits for, and since when, only when the runtime reports a hold', async () => {
  jest.setSystemTime(DEADLINE * 1000 + MINUTE_MS);
  setup([
    { ...TIMER, hold: HELD_BY_RUNNING },
    { ...PROGRAM, hold: { ...HELD_BY_RUNNING, task_status: 'queued' } },
  ]);
  await flush();
  expect(screen.getByText(OVERDUE)).toBeInTheDocument();
  expect(
    screen.getByText(`· waiting for @atlas to finish a task started at ${taskLabel}`),
  ).toBeInTheDocument();
  expect(screen.getByText(`Wait on make timed out at ${deadlineLabel}`)).toBeInTheDocument();
  expect(
    screen.getByText(`· waiting for @atlas to get through a queued task from ${taskLabel}`, {
      exact: false,
    }),
  ).toBeInTheDocument();
  expect(screen.queryByText(/held/i)).toBeNull();
});

it('puts the overdue hours with the deadline and flags a stale hold in its own words', async () => {
  jest.setSystemTime(DEADLINE * 1000 + MINUTE_MS);
  const stale = { ...HELD_BY_RUNNING, held_secs: 7 * HOUR + 120, stale: true };
  setup([{ ...TIMER, hold: stale }]);
  await flush();
  expect(screen.getByText(`Overdue for 7 h (since ${deadlineLabel})`)).toBeInTheDocument();
  const notice = screen.getByText('Longer than expected.');
  expect(notice).toHaveAttribute('role', 'status');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByText(/held/i)).toBeNull();
});

it('puts a stale program wake hours after its timeout, never as running', async () => {
  jest.setSystemTime(DEADLINE * 1000 + MINUTE_MS);
  const stale = { ...HELD_BY_RUNNING, held_secs: 7 * HOUR, stale: true };
  setup([{ ...PROGRAM, hold: stale }]);
  await flush();
  expect(
    screen.getByText(`Wait on make timed out at ${deadlineLabel} (7 h ago)`),
  ).toBeInTheDocument();
});

it('does not say longer than expected for a hold that is not stale', async () => {
  jest.setSystemTime(DEADLINE * 1000 + MINUTE_MS);
  setup([{ ...TIMER, hold: { ...HELD_BY_RUNNING, stale: false } }]);
  await flush();
  expect(screen.queryByText(/longer than expected/i)).toBeNull();
  expect(screen.queryByRole('status')).toBeNull();
});

it('leaves the start out of a hold whose task time is unknown', async () => {
  jest.setSystemTime(DEADLINE * 1000);
  setup([{ ...TIMER, hold: { ...HELD_BY_RUNNING, task_since: 0 } }]);
  await flush();
  expect(screen.getByText('· waiting for @atlas to finish a running task')).toBeInTheDocument();
});

it('reads an unknown or empty task status as a plain task, without a gap', async () => {
  jest.setSystemTime(DEADLINE * 1000);
  setup([
    { ...TIMER, id: 'w5', hold: { ...HELD_BY_RUNNING, task_status: '', task_since: 0 } },
    { ...TIMER, id: 'w6', hold: { ...HELD_BY_RUNNING, task_status: 'paused', task_since: 0 } },
  ]);
  await flush();
  expect(screen.getAllByText('· waiting for @atlas to finish a task')).toHaveLength(2);
});

it('names the weekday of a task that started on another day', async () => {
  jest.setSystemTime(DEADLINE * 1000);
  const dayBefore = DEADLINE - 24 * HOUR;
  setup([{ ...TIMER, hold: { ...HELD_BY_RUNNING, task_since: dayBefore } }]);
  await flush();
  const at = new Date(dayBefore * 1000);
  const day = at.toLocaleDateString(undefined, { weekday: 'short' });
  const time = at.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  expect(
    screen.getByText(`· waiting for @atlas to finish a task started at ${day} ${time}`),
  ).toBeInTheDocument();
});

it('leaves the time out of an overdue line whose deadline is unreadable', async () => {
  jest.setSystemTime(DEADLINE * 1000);
  setup([{ ...TIMER, deadline_at: -Infinity }]);
  await flush();
  expect(screen.getByText('Overdue')).toBeInTheDocument();
});

it('turns a line overdue as time passes, without reading again', async () => {
  const { listWakes } = setup([TIMER]);
  await flush();
  await show('hidden');
  await advance(2 * MINUTE_MS);
  expect(screen.getByText(`Waiting until ${deadlineLabel}`)).toBeInTheDocument();
  await advance(MINUTE_MS);
  expect(screen.getByText(OVERDUE)).toBeInTheDocument();
  expect(listWakes).toHaveBeenCalledTimes(1);
});

it('reads again every minute, on window focus and on becoming visible', async () => {
  const { listWakes } = setup([TIMER]);
  await flush();
  await advance(MINUTE_MS);
  expect(listWakes).toHaveBeenCalledTimes(2);
  await focusWindow();
  expect(listWakes).toHaveBeenCalledTimes(3);
  await show('visible');
  expect(listWakes).toHaveBeenCalledTimes(4);
});

it('does not read while hidden, and reads on return', async () => {
  const { listWakes, rerender } = setup([TIMER]);
  await flush();
  await show('hidden');
  await advance(2 * MINUTE_MS);
  await focusWindow();
  rerender(true);
  await flush();
  expect(listWakes).toHaveBeenCalledTimes(1);
  await show('visible');
  expect(listWakes).toHaveBeenCalledTimes(2);
});

it('leaves no timer or listener behind after unmount', async () => {
  const { listWakes, unmount } = setup([TIMER]);
  await flush();
  unmount();
  expect(jest.getTimerCount()).toBe(0);
  await focusWindow();
  await show('visible');
  expect(listWakes).toHaveBeenCalledTimes(1);
});

it('keeps the newer answer when an earlier read answers late', async () => {
  const { listWakes } = setup([]);
  await flush();
  let answerSlow: (wakes: PendingWake[]) => void = () => undefined;
  listWakes.mockImplementationOnce(() => new Promise((resolve) => (answerSlow = resolve)));
  await focusWindow();
  await focusWindow();
  await act(async () => answerSlow([TIMER]));
  expect(screen.queryByRole('button')).toBeNull();
});

const AGENT: Agent = { id: 'a1', handle: 'atlas', status: 'active' };

/** A conversation with the computer API, its stream handlers captured. */
function converse() {
  const handlers: { current?: StreamHandlers } = {};
  const listWakes = jest.fn(async () => [TIMER]);
  const api = {
    listAgentThreads: jest.fn(async () => ({ threads: [] })),
    listApprovals: jest.fn(async () => ({ approvals: [], nextAfter: null })),
  } as unknown as Api;
  const computer = {
    api: { listWakes, listPackages: jest.fn(async () => ({ offer: null, packages: [] })) },
  } as unknown as ComputerAccess;
  render(
    <Conversation
      {...{ agent: AGENT, agents: [AGENT], api, computer }}
      stream={(h: StreamHandlers) => {
        handlers.current = h;
        return () => undefined;
      }}
      newId={() => 'NEW'}
      stepUp={jest.fn()}
      onUnauthorized={jest.fn()}
      onOpenAgentChat={jest.fn()}
    />,
  );
  const emit = (type: string, payload: Record<string, unknown>) =>
    act(async () => handlers.current?.onEvent({ id: `E-${type}`, type, payload }));
  return { listWakes, emit };
}

it.each([
  ['computer.wake_fired', { agentId: 'a1' }, { agentId: 'a2' }],
  ['task.created', { ownerAgentId: 'a1' }, { ownerAgentId: 'a2' }],
])('reads again on %s of this agent only, from any thread', async (type, own, other) => {
  const { listWakes, emit } = converse();
  await flush();
  const before = listWakes.mock.calls.length;
  await emit(type, { ...other, taskId: 'T1', threadId: 'ELSEWHERE' });
  expect(listWakes).toHaveBeenCalledTimes(before);
  await emit(type, { ...own, taskId: 'T2', threadId: 'ELSEWHERE' });
  expect(listWakes).toHaveBeenCalledTimes(before + 1);
});
