import { act, renderHook } from '@testing-library/react';
import type { ComputerPackages } from '@magnet/api-contract';
import type { ComputerApi, SharedComputerApi } from '../computerApi';
import { usePackages } from './usePackages';

const PACKAGES: ComputerPackages = { approved: [], offer: null, shared: true, autoReinstall: true };
const ANSWER = { reinstall: ['jq'], forget: [] };

function fakes() {
  const calls = {
    listPackages: jest.fn(async () => PACKAGES),
    answerOffer: jest.fn(async () => ({ status: 'installing' as const })),
    forgetPackage: jest.fn(async () => undefined),
    setPackageSettings: jest.fn(async (...args: unknown[]) => ({ autoReinstall: args.at(-1) })),
  };
  return calls;
}

describe('usePackages', () => {
  it('drives the agent api with the agent id first', async () => {
    const c = fakes();
    const api = c as unknown as ComputerApi;
    const { result } = renderHook(() => usePackages({ api, agentId: 'a1', enabled: true }));
    await act(async () => undefined);
    expect(c.listPackages).toHaveBeenCalledWith('a1');
    await act(async () => void (await result.current.answer('o1', ANSWER)));
    expect(c.answerOffer).toHaveBeenCalledWith('a1', 'o1', ANSWER);
    await act(async () => void (await result.current.forget('jq')));
    expect(c.forgetPackage).toHaveBeenCalledWith('a1', 'jq');
    await act(async () => void (await result.current.setAutoReinstall(false)));
    expect(c.setPackageSettings).toHaveBeenCalledWith('a1', false);
  });

  it('drives the shared api without an agent id', async () => {
    const c = fakes();
    const api = c as unknown as SharedComputerApi;
    const { result } = renderHook(() => usePackages({ api, enabled: true }));
    await act(async () => undefined);
    expect(c.listPackages).toHaveBeenCalledWith();
    expect(result.current.phase).toBe('ready');
    await act(async () => void (await result.current.answer('o1', ANSWER)));
    expect(c.answerOffer).toHaveBeenCalledWith('o1', ANSWER);
    await act(async () => void (await result.current.forget('jq')));
    expect(c.forgetPackage).toHaveBeenCalledWith('jq');
    await act(async () => void (await result.current.setAutoReinstall(true)));
    expect(c.setPackageSettings).toHaveBeenCalledWith(true);
  });
});
