import { act, fireEvent, render, screen } from '@testing-library/react';
import type { Agent, Api } from '../api';
import type { StreamHandlers } from '../stream';
import { Conversation } from './Conversation';

const AGENT: Agent = { id: 'A1', handle: 'atlas', status: 'active' };
const GOOD = { name: 'Good answer' };
const BAD = { name: 'Bad answer' };

function setup(extra: Partial<Api> = {}) {
  const handlers: { current?: StreamHandlers } = {};
  const api = {
    getLatestThreadEvents: jest.fn(),
    listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
    postMessage: jest.fn().mockResolvedValue(undefined),
    ...extra,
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
    />,
  );
  const emit = (event: { id: string; type: string; payload: Record<string, unknown> }): void =>
    act(() => handlers.current?.onEvent(event));
  return { api, emit };
}

async function sendAndFinishReply(emit: ReturnType<typeof setup>['emit']): Promise<void> {
  await act(async () => undefined);
  fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: 'hi' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  await act(async () => undefined);
  emit({ id: 'C1', type: 'task.created', payload: { taskId: 'T1', threadId: 'NEW' } });
  emit({
    id: 'R1',
    type: 'agent.reply',
    payload: { taskId: 'T1', threadId: 'NEW', agentId: 'A1', text: 'done' },
  });
  emit({ id: 'D1', type: 'task.completed', payload: { taskId: 'T1', threadId: 'NEW' } });
}

describe('Conversation feedback', () => {
  it('shows thumbs on a finished task and a vote calls api.taskFeedback once', async () => {
    const taskFeedback = jest.fn().mockResolvedValue('down');
    const { emit } = setup({ taskFeedback });
    await sendAndFinishReply(emit);
    fireEvent.click(screen.getByRole('button', GOOD));
    expect(await screen.findByRole('button', { ...BAD, pressed: true })).toBeDisabled();
    expect(taskFeedback).toHaveBeenCalledTimes(1);
    expect(taskFeedback).toHaveBeenCalledWith('T1', 'up');
  });

  it('shows no thumbs when the Api has no taskFeedback', async () => {
    const { emit } = setup();
    await sendAndFinishReply(emit);
    expect(screen.getByText('done')).toBeInTheDocument();
    expect(screen.queryByRole('button', GOOD)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', BAD)).not.toBeInTheDocument();
  });
});
