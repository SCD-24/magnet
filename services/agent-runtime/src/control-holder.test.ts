import { ControlLock } from '@magnet/guard-proto';
import { describe, expect, it, vi } from 'vitest';
import { CONTROL_READ_TIMEOUT_MS, readControlHolderActivity } from './control-holder.js';
import type { ComputerSettingsClient } from './context-environment.js';

const IDS = { userId: 'U', agentId: 'A' };

function clientWith(getControl: ComputerSettingsClient['getControl']): ComputerSettingsClient {
  return { getComputerSettings: vi.fn(), ...(getControl ? { getControl } : {}) };
}

describe('readControlHolder', () => {
  it.each([
    [ControlLock.AGENT, { holder: 'agent' }],
    [ControlLock.REQUESTED, { holder: 'agent' }],
    [ControlLock.USER, { holder: 'user' }],
    [ControlLock.HANDOFF_PENDING, { holder: 'user' }],
    [ControlLock.UNSPECIFIED, { holder: 'unknown', clientAbsent: false }],
  ])('maps lock %s to its holder', async (lock, expected) => {
    const getControl = vi.fn(() => Promise.resolve({ lock }));
    const read = readControlHolderActivity({ computerRuntime: clientWith(getControl) });
    expect(await read(IDS)).toEqual(expected);
    expect(getControl).toHaveBeenCalledWith(IDS, { timeoutMs: CONTROL_READ_TIMEOUT_MS });
  });

  it('answers unknown with the client absent when no client is wired', async () => {
    expect(await readControlHolderActivity({})(IDS)).toEqual({
      holder: 'unknown',
      clientAbsent: true,
    });
    const noRpc = readControlHolderActivity({ computerRuntime: clientWith(undefined) });
    expect(await noRpc(IDS)).toEqual({ holder: 'unknown', clientAbsent: true });
  });

  it('logs a failed call and answers unknown without throwing', async () => {
    const warn = vi.fn();
    const getControl = vi.fn(() => Promise.reject(new Error('unavailable')));
    const read = readControlHolderActivity({
      computerRuntime: clientWith(getControl),
      logger: { warn } as never,
    });
    expect(await read(IDS)).toEqual({ holder: 'unknown', clientAbsent: false });
    expect(warn).toHaveBeenCalledWith(
      { event: 'computer.control_unreadable', agentId: 'A', error: 'unavailable' },
      expect.any(String),
    );
  });
});
