import { act, renderHook, waitFor } from '@testing-library/react';
import { ApiError, type Agent } from './api';
import { useSession } from './useSession';

const ASSISTANT: Agent = { id: 'A1', handle: 'sam-agent', status: 'active' };

function setup(overrides: Record<string, jest.Mock> = {}) {
  const api = {
    getMe: jest
      .fn()
      .mockResolvedValue({ username: 'sam', defaultAgentId: 'A1', agentBootstrap: 'created' }),
    listAgents: jest.fn().mockResolvedValue({ agents: [ASSISTANT], nextPageToken: null }),
    bootstrapAgent: jest.fn().mockResolvedValue({ status: 'done', agentId: null }),
    ...overrides,
  };
  const auth = {
    load: jest.fn().mockResolvedValue('tok'),
    onChange: jest.fn(() => () => undefined),
  };
  return { api, ...renderHook(() => useSession(auth as never, api as never)) };
}

describe('useSession first-agent bootstrap', () => {
  it('records the created Assistant and the bootstrap outcome', async () => {
    const { result } = setup();
    await waitFor(() => expect(result.current.phase).toBe('ready'));
    expect(result.current.agentBootstrap).toBe('created');
    expect(result.current.firstAgentId).toBe('A1');
  });

  it('keeps the greeting target across a later refresh that reports done', async () => {
    const { result, api } = setup();
    await waitFor(() => expect(result.current.phase).toBe('ready'));
    api.getMe.mockResolvedValue({ username: 'sam', defaultAgentId: 'A1', agentBootstrap: 'done' });
    await act(async () => result.current.refresh());
    expect(result.current.agentBootstrap).toBe('done');
    expect(result.current.firstAgentId).toBe('A1');
  });

  it('has no greeting target when the user already had agents', async () => {
    const getMe = jest
      .fn()
      .mockResolvedValue({ username: 'sam', defaultAgentId: 'A1', agentBootstrap: 'done' });
    const { result } = setup({ getMe });
    await waitFor(() => expect(result.current.phase).toBe('ready'));
    expect(result.current.firstAgentId).toBeNull();
  });

  it('treats a backend without the field as unknown', async () => {
    const getMe = jest.fn().mockResolvedValue({ username: 'sam', defaultAgentId: 'A1' });
    const { result } = setup({ getMe });
    await waitFor(() => expect(result.current.phase).toBe('ready'));
    expect(result.current.agentBootstrap).toBeNull();
  });

  it('bootstrap retries the backend and then reloads the session', async () => {
    const getMe = jest
      .fn()
      .mockResolvedValueOnce({ username: 'sam', defaultAgentId: null, agentBootstrap: 'failed' })
      .mockResolvedValue({ username: 'sam', defaultAgentId: 'A1', agentBootstrap: 'done' });
    const listAgents = jest
      .fn()
      .mockResolvedValueOnce({ agents: [], nextPageToken: null })
      .mockResolvedValue({ agents: [ASSISTANT], nextPageToken: null });
    const { result, api } = setup({ getMe, listAgents });
    await waitFor(() => expect(result.current.phase).toBe('ready'));
    expect(result.current.agents).toEqual([]);
    await act(async () => result.current.bootstrap());
    expect(api.bootstrapAgent).toHaveBeenCalledTimes(1);
    expect(result.current.agents).toEqual([ASSISTANT]);
  });

  it('bootstrap keeps the session when the retry fails', async () => {
    const bootstrapAgent = jest.fn().mockRejectedValue(new ApiError(502, 'unknown'));
    const { result, api } = setup({ bootstrapAgent });
    await waitFor(() => expect(result.current.phase).toBe('ready'));
    await act(async () => result.current.bootstrap());
    expect(result.current.phase).toBe('ready');
    expect(api.getMe).toHaveBeenCalledTimes(1);
  });

  it('bootstrap signs out on a 401', async () => {
    const bootstrapAgent = jest.fn().mockRejectedValue(new ApiError(401, 'unauthorized'));
    const { result } = setup({ bootstrapAgent });
    await waitFor(() => expect(result.current.phase).toBe('ready'));
    await act(async () => result.current.bootstrap());
    expect(result.current.phase).toBe('signedOut');
  });
});
