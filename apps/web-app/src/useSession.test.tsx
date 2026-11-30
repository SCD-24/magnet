import { act, renderHook, waitFor } from '@testing-library/react';
import { ApiError } from './api';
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

/** Renders the hook with a controllable auth token and a ready-able api. */
function setupAuth(
  token: string | null,
  getMe = jest.fn().mockResolvedValue({ defaultAgentId: null }),
) {
  let change: (next: string | null) => void = () => undefined;
  const api = {
    getMe,
    listAgents: jest.fn().mockResolvedValue({ agents: [], nextPageToken: null }),
  };
  const auth = {
    load: jest.fn().mockResolvedValue(token),
    onChange: jest.fn((cb: (next: string | null) => void) => {
      change = cb;
      return () => undefined;
    }),
  };
  const hook = renderHook(() => useSession(auth as never, api as never));
  return { hook, change: (next: string | null) => change(next) };
}

describe('useSession signedOutReason', () => {
  it('is noSession when load finds no token', async () => {
    const { hook } = setupAuth(null);
    await waitFor(() => expect(hook.result.current.phase).toBe('signedOut'));
    expect(hook.result.current.signedOutReason).toBe('noSession');
  });

  it('is ended when the token is lost after loading', async () => {
    const { hook, change } = setupAuth('tok');
    await waitFor(() => expect(hook.result.current.phase).toBe('ready'));
    expect(hook.result.current.signedOutReason).toBeNull();
    act(() => change(null));
    expect(hook.result.current.phase).toBe('signedOut');
    expect(hook.result.current.signedOutReason).toBe('ended');
  });

  it('is ended when getMe is unauthorized at startup', async () => {
    const getMe = jest.fn().mockRejectedValue(new ApiError(401, 'unauthorized'));
    const { hook } = setupAuth('tok', getMe);
    await waitFor(() => expect(hook.result.current.phase).toBe('signedOut'));
    expect(hook.result.current.signedOutReason).toBe('ended');
  });

  it('is ended after expire()', async () => {
    const { hook } = setupAuth('tok');
    await waitFor(() => expect(hook.result.current.phase).toBe('ready'));
    act(() => hook.result.current.expire());
    expect(hook.result.current.signedOutReason).toBe('ended');
  });
});

describe('useSession.replaceAgent', () => {
  it('takes a saved agent in place, clearing an omitted effort and keeping the rest', async () => {
    const atlas = { id: 'A1', handle: 'atlas', status: 'active', title: 'Architect', version: 2 };
    const agents = [
      { ...atlas, effort: 'high', modelClass: 'triage' },
      { id: 'A2', handle: 'bolt', status: 'active', version: 1 },
    ];
    const getMe = jest.fn().mockResolvedValue({ defaultAgentId: null });
    const listAgents = jest.fn().mockResolvedValue({ agents, nextPageToken: null });
    const auth = {
      load: jest.fn().mockResolvedValue('tok'),
      onChange: jest.fn(() => () => undefined),
    };
    const { result } = renderHook(() => useSession(auth as never, { getMe, listAgents } as never));
    await waitFor(() => expect(result.current.phase).toBe('ready'));
    act(() => result.current.replaceAgent({ ...atlas, title: 'Release captain', version: 3 }));
    expect(result.current.agents.map((a) => a.id)).toEqual(['A1', 'A2']);
    const saved = { title: 'Release captain', version: 3, modelClass: 'triage' };
    expect(result.current.agents[0]).toMatchObject(saved);
    expect(result.current.agents[0]?.effort).toBeUndefined();
    expect(result.current.agents[1]).toEqual(agents[1]);
  });
});

describe('useSession.setDefaultAgentId', () => {
  it('records the new default in the ready session', async () => {
    const getMe = jest.fn().mockResolvedValue({ defaultAgentId: 'A1' });
    const { result } = setup(getMe);
    await waitFor(() => expect(result.current.phase).toBe('ready'));
    expect(result.current.defaultAgentId).toBe('A1');
    act(() => result.current.setDefaultAgentId('A2'));
    expect(result.current.defaultAgentId).toBe('A2');
  });
});

describe('useSession archived agents', () => {
  async function ready() {
    const agents = [
      { id: 'A1', handle: 'atlas', status: 'active', version: 2 },
      { id: 'A2', handle: 'bolt', status: 'active', version: 1 },
      { id: 'A3', handle: 'crux', status: 'archived', version: 4 },
    ];
    const getMe = jest.fn().mockResolvedValue({ defaultAgentId: 'A1' });
    const listAgents = jest.fn().mockResolvedValue({ agents, nextPageToken: null });
    const auth = {
      load: jest.fn().mockResolvedValue('tok'),
      onChange: jest.fn(() => () => undefined),
    };
    const hook = renderHook(() => useSession(auth as never, { getMe, listAgents } as never));
    await waitFor(() => expect(hook.result.current.phase).toBe('ready'));
    return { hook, listAgents, agents };
  }

  it('requests archived agents and keeps them apart from the active ones', async () => {
    const { hook, listAgents } = await ready();
    expect(listAgents).toHaveBeenCalledWith(expect.objectContaining({ includeArchived: true }));
    expect(hook.result.current.agents.map((a) => a.id)).toEqual(['A1', 'A2']);
    expect(hook.result.current.archivedAgents.map((a) => a.id)).toEqual(['A3']);
    expect(hook.result.current.defaultAgentId).toBe('A1');
  });

  it('placeAgent moves an agent to the list its status names', async () => {
    const { hook, agents } = await ready();
    act(() => hook.result.current.placeAgent({ ...agents[1], status: 'archived', version: 2 }));
    expect(hook.result.current.agents.map((a) => a.id)).toEqual(['A1']);
    expect(hook.result.current.archivedAgents.map((a) => a.id)).toEqual(['A3', 'A2']);
    act(() => hook.result.current.placeAgent({ ...agents[2], status: 'active', version: 5 }));
    expect(hook.result.current.agents.map((a) => a.id)).toEqual(['A1', 'A3']);
    expect(hook.result.current.archivedAgents.map((a) => a.id)).toEqual(['A2']);
  });

  it('removeAgent drops a deleted agent from both lists', async () => {
    const { hook } = await ready();
    act(() => hook.result.current.removeAgent('A3'));
    act(() => hook.result.current.removeAgent('A2'));
    expect(hook.result.current.archivedAgents).toEqual([]);
    expect(hook.result.current.agents.map((a) => a.id)).toEqual(['A1']);
  });
});
