import { act, fireEvent, render, screen } from '@testing-library/react';
import type { Agent, Api } from '../api';
import type { StreamHandlers } from '../stream';
import { Conversation } from './Conversation';
import { STALLED_AFTER_MS, STILL_WORKING_AFTER_MS } from './useChat';

const AGENT: Agent = { id: 'A1', handle: 'atlas', status: 'active' };
const WORKING = '@atlas is working…';

const RELOADED_THREAD = 'RELOADED';

/** A thread reloaded from history: its running task was created before the page opened. */
const RELOADED_HISTORY = [
  {
    id: 'H0',
    type: 'message.received',
    payload: { threadId: RELOADED_THREAD, text: 'hello', targetAgentId: AGENT.id },
  },
  {
    id: 'H1',
    type: 'task.created',
    task_id: 'T1',
    payload: { taskId: 'T1', threadId: RELOADED_THREAD, ownerAgentId: AGENT.id },
    occurred_at: '2030-01-01T00:00:00.000Z',
  },
];

function setup(history?: unknown[]) {
  const handlers: { current?: StreamHandlers } = {};
  const api = {
    getLatestThreadEvents: jest
      .fn()
      .mockResolvedValue({ events: history ?? [], prevBefore: null, openTasks: [] }),
    listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
    postMessage: jest.fn().mockResolvedValue(undefined),
    cancelTasks: jest.fn().mockResolvedValue({ task_ids: ['T1'] }),
  } as unknown as Api;
  render(
    <Conversation
      agent={AGENT}
      agents={[AGENT]}
      api={api}
      stream={(h: StreamHandlers) => {
        handlers.current = h;
        return () => undefined;
      }}
      newId={() => 'NEW'}
      stepUp={jest.fn()}
      onUnauthorized={jest.fn()}
      onOpenAgentChat={jest.fn()}
      reopen={history ? { threadId: RELOADED_THREAD, messageId: 'none' } : undefined}
    />,
  );
  const alive = (taskId: string): void => act(() => handlers.current?.onAlive?.(taskId));
  const emit = (event: { id: string; type: string; payload: Record<string, unknown> }): void =>
    act(() => handlers.current?.onEvent(event));
  return { emit, alive };
}

async function send(text = 'hello') {
  await act(async () => undefined);
  fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  await act(async () => undefined);
}

const advance = (ms: number): void => {
  act(() => {
    jest.advanceTimersByTime(ms);
  });
};

describe('Conversation working status', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('shows while pending, through Still working, and clears when the turn stalls', async () => {
    setup();
    await send();
    expect(screen.getByText(WORKING)).toBeInTheDocument();
    advance(STILL_WORKING_AFTER_MS);
    expect(screen.getAllByText('Still working…').length).toBeGreaterThan(0);
    expect(screen.getByText(WORKING)).toBeInTheDocument();
    advance(STALLED_AFTER_MS - STILL_WORKING_AFTER_MS);
    expect(screen.getByRole('group', { name: 'No response from @atlas.' })).toBeInTheDocument();
    expect(screen.queryByText(WORKING)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  const created = { id: 'C1', type: 'task.created', payload: { taskId: 'T1', threadId: 'NEW' } };
  const cancelled = {
    id: 'X1',
    type: 'task.cancelled',
    payload: { taskId: 'T1', threadId: 'NEW' },
  };

  it('offers Stop at once and keeps it through events and alive frames', async () => {
    const { emit, alive } = setup();
    await send();
    emit(created);
    expect(screen.getByRole('button', { name: 'Stop @atlas' })).toBeInTheDocument();
    expect(screen.queryByText('Still working…')).not.toBeInTheDocument();
    advance(STILL_WORKING_AFTER_MS - 1);
    emit({ id: 'P1', type: 'tool.progress', payload: { taskId: 'T1', threadId: 'NEW' } });
    advance(STILL_WORKING_AFTER_MS - 1);
    alive('T1');
    advance(STILL_WORKING_AFTER_MS - 1);
    expect(screen.getByRole('button', { name: 'Stop @atlas' })).toBeInTheDocument();
    expect(screen.queryByText('Still working…')).not.toBeInTheDocument();
  });

  it('offers Stop for a running task restored after a reload', async () => {
    setup(RELOADED_HISTORY);
    expect(await screen.findByRole('button', { name: 'Stop @atlas' })).toBeInTheDocument();
  });

  it('says Stopping… after Stop and clears once the server cancelled the task', async () => {
    const { emit } = setup();
    await send();
    emit(created);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Stop @atlas' })));
    expect(screen.getByText('Stopping…').closest('[role="status"]')).not.toBeNull();
    expect(screen.getByText(WORKING)).toBeInTheDocument();
    emit(cancelled);
    expect(screen.queryByText(WORKING)).not.toBeInTheDocument();
    expect(screen.getAllByText('Stopped.').length).toBeGreaterThan(0);
  });

  it('clears after Stop waiting on a stalled turn once the server cancelled it', async () => {
    const { emit } = setup();
    await send();
    emit(created);
    advance(STILL_WORKING_AFTER_MS);
    advance(STALLED_AFTER_MS - STILL_WORKING_AFTER_MS);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Stop waiting' })));
    emit(cancelled);
    expect(screen.queryByText(WORKING)).not.toBeInTheDocument();
  });

  it('offers Send now while a task is pending', async () => {
    const { emit } = setup();
    await send();
    expect(screen.queryByRole('button', { name: 'Send now' })).not.toBeInTheDocument();
    emit(created);
    expect(screen.getByRole('button', { name: 'Send now' })).toBeInTheDocument();
  });

  it('clears after task.failed', async () => {
    const { emit } = setup();
    await send();
    emit({ id: 'C1', type: 'task.created', payload: { taskId: 'T1', threadId: 'NEW' } });
    expect(screen.getByText(WORKING)).toBeInTheDocument();
    emit({ id: 'F1', type: 'task.failed', payload: { taskId: 'T1', threadId: 'NEW', code: 'x' } });
    expect(screen.queryByText(WORKING)).not.toBeInTheDocument();
  });
});
