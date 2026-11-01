import { act, renderHook } from '@testing-library/react';
import type { Agent, Api } from '../api';
import type { StreamHandlers } from '../stream';
import { useChat } from './useChat';

const AGENT: Agent = { id: 'A1', handle: 'atlas', status: 'active' };
const ROOM_ID = 'R1';
const OWNER = 'A2';
const failedEvent = (agentId?: string) => ({
  id: 'F1',
  type: 'task.failed',
  payload: { taskId: 'T1', threadId: ROOM_ID, code: 'provider', error: 'raw', agentId },
});

function setup(room: { id: string } | undefined) {
  const handlers: { current?: StreamHandlers } = {};
  const postMessage = jest.fn().mockResolvedValue(undefined);
  const api = {
    getThreadEvents: jest.fn().mockResolvedValue({ events: [], nextAfter: null }),
    listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
    postMessage,
  } as unknown as Api;
  const deps = {
    agent: AGENT,
    api,
    room,
    stream: (h: StreamHandlers) => {
      handlers.current = h;
      return () => undefined;
    },
    newId: () => 'NEW',
    stepUp: jest.fn(),
    onUnauthorized: jest.fn(),
  };
  const view = renderHook(() => useChat(deps));
  return { view, postMessage, handlers };
}

async function failAndRetry(room: { id: string } | undefined, agentId?: string) {
  const { view, postMessage, handlers } = setup(room);
  const threadId = room?.id ?? 'NEW';
  await act(async () => undefined);
  act(() => view.result.current.send('hello'));
  await act(async () => undefined);
  postMessage.mockClear();
  const created = { id: 'C1', type: 'task.created', payload: { taskId: 'T1', threadId } };
  const event = failedEvent(agentId);
  act(() => handlers.current?.onEvent(created));
  act(() => handlers.current?.onEvent({ ...event, payload: { ...event.payload, threadId } }));
  const card = view.result.current.state.turns.find((turn) => turn.role === 'failure');
  act(() => view.result.current.retry(card?.id ?? ''));
  await act(async () => undefined);
  return postMessage;
}

describe('useChat retry targeting', () => {
  it('retries a room failure to the agent that failed only', async () => {
    const postMessage = await failAndRetry({ id: ROOM_ID }, OWNER);
    expect(postMessage).toHaveBeenCalledWith({
      threadId: ROOM_ID,
      text: 'hello',
      targetAgentId: OWNER,
    });
  });

  it('keeps the untargeted resend when the failure names no agent', async () => {
    const postMessage = await failAndRetry({ id: ROOM_ID });
    expect(postMessage).toHaveBeenCalledWith({ threadId: ROOM_ID, text: 'hello' });
  });

  it('leaves a direct chat retry body unchanged', async () => {
    const postMessage = await failAndRetry(undefined, OWNER);
    expect(postMessage).toHaveBeenCalledWith({
      threadId: 'NEW',
      text: 'hello',
      targetAgentId: AGENT.id,
    });
  });
});
