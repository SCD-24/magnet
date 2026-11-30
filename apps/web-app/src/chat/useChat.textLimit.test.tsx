import { act, renderHook } from '@testing-library/react';
import { ApiError, errorOf, type Agent, type Api } from '../api';
import { useChat } from './useChat';

const AGENT: Agent = { id: 'A1', handle: 'atlas', status: 'active' };

describe('useChat when the server refuses a text over the limit', () => {
  it('shows the length sentence, not the generic rejection', async () => {
    const rejected = errorOf(400, {
      code: 'invalid_body',
      message: 'invalid request body',
      fields: { text: ['Too big: expected string to have <=8000 characters'] },
    });
    expect(rejected).toBeInstanceOf(ApiError);
    const api = {
      getLatestThreadEvents: jest
        .fn()
        .mockResolvedValue({ events: [], prevBefore: null, openTasks: [] }),
      listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
      listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
      postMessage: jest.fn().mockRejectedValue(rejected),
    } as unknown as Api;
    const deps = {
      agent: AGENT,
      api,
      stream: () => () => undefined,
      newId: () => 'NEW',
      stepUp: jest.fn(),
      onUnauthorized: jest.fn(),
    };
    const view = renderHook(() => useChat(deps));
    await act(async () => undefined);
    act(() => view.result.current.send('a'.repeat(8001)));
    await act(async () => undefined);
    const error = view.result.current.state.turns.find((turn) => turn.role === 'error');
    expect(error?.text).toBe(
      'Error: That message is over 8,000 characters. Shorten it or split it into two messages.',
    );
  });
});
