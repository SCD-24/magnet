import { act, renderHook } from '@testing-library/react';
import { ApiError } from '../api';
import type { ComputerApi, SharedComputerApi } from '../computerApi';
import { RESTART_REFUSAL_TEXT, useComputerRestart } from './useComputerRestart';

const RESTARTED = { vm_id: 'vm1', state: 'STARTING', version: 3 };
const HTTP_CONFLICT = 409;

function agentApi() {
  const restartComputer = jest.fn<Promise<typeof RESTARTED>, [string, unknown]>(
    async () => RESTARTED,
  );
  return { restartComputer, api: { restartComputer } as unknown as ComputerApi };
}

function sharedApi() {
  const restartComputer = jest.fn<Promise<typeof RESTARTED>, [unknown]>(async () => RESTARTED);
  return { restartComputer, api: { restartComputer } as unknown as SharedComputerApi };
}

describe('useComputerRestart', () => {
  it('restarts an agent computer with the agent id and no reset flag by default', async () => {
    const { api, restartComputer } = agentApi();
    const onSettled = jest.fn();
    const { result } = renderHook(() => useComputerRestart({ api, agentId: 'a1', onSettled }));
    await act(async () => result.current.restart(true));
    expect(restartComputer).toHaveBeenCalledWith('a1', { confirm_stop_programs: true });
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(result.current.message).toBe('Restarting the computer.');
  });

  it('sends reset_system_disk to the agent computer when asked', async () => {
    const { api, restartComputer } = agentApi();
    const { result } = renderHook(() =>
      useComputerRestart({ api, agentId: 'a1', onSettled: jest.fn() }),
    );
    await act(async () => result.current.restart(false, false, true));
    expect(restartComputer).toHaveBeenCalledWith('a1', {
      confirm_stop_programs: false,
      reset_system_disk: true,
    });
  });

  it('restarts the shared computer without an agent id', async () => {
    const { api, restartComputer } = sharedApi();
    const { result } = renderHook(() => useComputerRestart({ api, onSettled: jest.fn() }));
    await act(async () => result.current.restart(true));
    expect(restartComputer).toHaveBeenCalledWith({ confirm_stop_programs: true });
    await act(async () => result.current.restart(false, false, true));
    expect(restartComputer).toHaveBeenLastCalledWith({
      confirm_stop_programs: false,
      reset_system_disk: true,
    });
  });

  it('shows the same refusal text for the shared computer', async () => {
    const { api, restartComputer } = sharedApi();
    restartComputer.mockRejectedValueOnce(
      new ApiError(HTTP_CONFLICT, 'conflict', 'restart_input_held'),
    );
    const { result } = renderHook(() => useComputerRestart({ api, onSettled: jest.fn() }));
    await act(async () => result.current.restart(false));
    expect(result.current.message).toBe(RESTART_REFUSAL_TEXT.restart_input_held);
  });
});
