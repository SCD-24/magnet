import { act, renderHook, waitFor } from '@testing-library/react';
import { ApiError } from './api';
import { useSession } from './useSession';

const AGENT = { id: 'a1' };

function setup(listAgents: jest.Mock) {
  const getMe = jest.fn().mockResolvedValue({ defaultAgentId: null });
  const api = { getMe, listAgents };
  const auth = {
    load: jest.fn().mockResolvedValue('tok'),
    onChange: jest.fn(() => () => undefined),
  };
  const hook = renderHook(() => useSession(auth as never, api as never));
  return { hook, getMe };
}

async function setupError(next: jest.Mock | null = null) {
  const listAgents = jest.fn().mockRejectedValueOnce(new Error('boom'));
  if (next) listAgents.mockImplementation(next);
  const ctx = setup(listAgents);
  await waitFor(() => expect(ctx.hook.result.current.phase).toBe('error'));
  return ctx;
}

describe('useSession.retry', () => {
  it('reports the load failure', async () => {
    const { hook } = await setupError();
    expect(hook.result.current.error).toBe('Could not load your agents.');
  });

  it('goes loading then ready with agents on success', async () => {
    const ok = jest.fn().mockResolvedValue({ agents: [AGENT], nextPageToken: null });
    const { hook } = await setupError(ok);
    act(() => hook.result.current.retry());
    expect(hook.result.current.phase).toBe('loading');
    await waitFor(() => expect(hook.result.current.phase).toBe('ready'));
    expect(hook.result.current.agents).toEqual([AGENT]);
  });

  it('returns to error when the retry fails again', async () => {
    const bad = jest.fn().mockRejectedValue(new Error('again'));
    const { hook } = await setupError(bad);
    act(() => hook.result.current.retry());
    await waitFor(() => expect(hook.result.current.phase).toBe('error'));
  });

  it('signs out when the retry is unauthorized', async () => {
    const bad = jest.fn().mockRejectedValue(new ApiError(401, 'unauthorized'));
    const { hook } = await setupError(bad);
    act(() => hook.result.current.retry());
    await waitFor(() => expect(hook.result.current.phase).toBe('signedOut'));
  });

  it('is a no-op outside the error phase', async () => {
    const ok = jest.fn().mockResolvedValue({ agents: [], nextPageToken: null });
    const { hook, getMe } = setup(ok);
    await waitFor(() => expect(hook.result.current.phase).toBe('ready'));
    act(() => hook.result.current.retry());
    expect(hook.result.current.phase).toBe('ready');
    expect(getMe).toHaveBeenCalledTimes(1);
  });

  it('performs one fetch for a double call', async () => {
    const ok = jest.fn().mockResolvedValue({ agents: [], nextPageToken: null });
    const { hook, getMe } = await setupError(ok);
    expect(getMe).toHaveBeenCalledTimes(1);
    act(() => {
      hook.result.current.retry();
      hook.result.current.retry();
    });
    await waitFor(() => expect(hook.result.current.phase).toBe('ready'));
    expect(getMe).toHaveBeenCalledTimes(2);
  });
});
