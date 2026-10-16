import { act, renderHook, waitFor } from '@testing-library/react';
import { useSession } from './useSession';

type Me = { defaultAgentId: null; modelProvidersReady?: boolean };

function deferred() {
  let resolve!: (me: Me) => void;
  const promise = new Promise<Me>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function setup(getMe: jest.Mock) {
  const listAgents = jest.fn().mockResolvedValue({ agents: [], nextPageToken: null });
  const api = { getMe, listAgents };
  const auth = {
    load: jest.fn().mockResolvedValue('tok'),
    onChange: jest.fn(() => () => undefined),
  };
  return renderHook(() => useSession(auth as never, api as never));
}

describe('useSession.refreshProviders', () => {
  it('applies only the latest request when results arrive out of order', async () => {
    const first = deferred();
    const second = deferred();
    const getMe = jest
      .fn()
      .mockResolvedValueOnce({ defaultAgentId: null, modelProvidersReady: true })
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { result } = setup(getMe);
    await waitFor(() => expect(result.current.phase).toBe('ready'));
    act(() => {
      result.current.refreshProviders();
      result.current.refreshProviders();
    });
    await act(async () => second.resolve({ defaultAgentId: null, modelProvidersReady: false }));
    await act(async () => first.resolve({ defaultAgentId: null, modelProvidersReady: true }));
    expect(result.current.modelProvidersReady).toBe(false);
  });

  it('applies an explicit value without calling getMe again', async () => {
    const getMe = jest.fn().mockResolvedValue({ defaultAgentId: null, modelProvidersReady: false });
    const { result } = setup(getMe);
    await waitFor(() => expect(result.current.phase).toBe('ready'));
    act(() => result.current.refreshProviders(true));
    expect(result.current.modelProvidersReady).toBe(true);
    expect(getMe).toHaveBeenCalledTimes(1);
  });
});
