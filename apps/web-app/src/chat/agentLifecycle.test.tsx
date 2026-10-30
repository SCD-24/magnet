import { act, renderHook, waitFor } from '@testing-library/react';
import { ApiError, type Agent, type Api } from '../api';
import { useAgentLifecycle } from './agentLifecycle';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active', version: 1 };
const BOLT: Agent = { id: 'A2', handle: 'bolt', status: 'active', version: 1 };

function setup(setDefaultAgent: jest.Mock) {
  const onDefaultChanged = jest.fn();
  const onUnauthorized = jest.fn();
  const api = { setDefaultAgent } as unknown as Api;
  const props = {
    agents: [ATLAS, BOLT],
    defaultAgentId: 'A1',
    api,
    onUnauthorized,
    onDefaultChanged,
  };
  const selection = { agent: ATLAS, select: jest.fn() };
  const hook = renderHook(() => useAgentLifecycle(props, selection));
  return { ...hook, onDefaultChanged, onUnauthorized };
}

describe('useAgentLifecycle.makeDefault', () => {
  it('calls the API and reports the default the server returned', async () => {
    const setDefaultAgent = jest.fn().mockResolvedValue({ defaultAgentId: 'A2' });
    const { result, onDefaultChanged } = setup(setDefaultAgent);
    act(() => result.current.makeDefault('A2'));
    await waitFor(() => expect(onDefaultChanged).toHaveBeenCalledWith('A2'));
    expect(setDefaultAgent).toHaveBeenCalledWith('A2');
    expect(result.current.errorFor('A2')).toBe('');
  });

  it('keeps the session unchanged and shows the failure', async () => {
    const setDefaultAgent = jest
      .fn()
      .mockRejectedValue(new ApiError(404, 'not_found', 'not_found'));
    const { result, onDefaultChanged } = setup(setDefaultAgent);
    act(() => result.current.makeDefault('A2'));
    await waitFor(() => expect(result.current.errorFor('A2')).not.toBe(''));
    expect(onDefaultChanged).not.toHaveBeenCalled();
  });

  it('says an archived agent cannot be the default', async () => {
    const setDefaultAgent = jest
      .fn()
      .mockRejectedValue(new ApiError(409, 'conflict', 'agent_archived'));
    const { result } = setup(setDefaultAgent);
    act(() => result.current.makeDefault('A2'));
    await waitFor(() => expect(result.current.errorFor('A2')).toMatch(/archived/));
  });

  it('signs out on an unauthorized response', async () => {
    const setDefaultAgent = jest.fn().mockRejectedValue(new ApiError(401, 'unauthorized'));
    const { result, onUnauthorized } = setup(setDefaultAgent);
    act(() => result.current.makeDefault('A2'));
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalled());
  });
});
