import { act, renderHook } from '@testing-library/react';
import type { ComputerSettings, ComputerSettingsSaved } from '@magnet/api-contract';
import { ApiError } from '../api';
import type { ComputerApi } from '../computerApi';
import { settingsFixture } from './computerFixtures';
import { useComputerSettings } from './useComputerSettings';

const settings = settingsFixture;
const NO_SIZE = { vcpus: null, mem_mib: null, workspace_gib: null };

function saved(over: Partial<ComputerSettings> = {}): ComputerSettingsSaved {
  return { ...settings(over), applies_on_next_wake: true };
}

function fakeApi() {
  const getComputerSettings = jest.fn<Promise<ComputerSettings>, [string]>(async () => settings());
  const putComputerSettings = jest.fn<Promise<ComputerSettingsSaved>, [string, unknown]>();
  return {
    api: { getComputerSettings, putComputerSettings } as unknown as ComputerApi,
    getComputerSettings,
    putComputerSettings,
  };
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function setup(over: { enabled?: boolean; onUnauthorized?: () => void } = {}) {
  const fake = fakeApi();
  const hook = renderHook(
    ({ enabled }) =>
      useComputerSettings({
        api: fake.api,
        agentId: 'a',
        enabled,
        onUnauthorized: over.onUnauthorized,
      }),
    { initialProps: { enabled: over.enabled ?? true } },
  );
  return { ...fake, ...hook };
}

describe('useComputerSettings', () => {
  it('loads once when enabled and not before', async () => {
    const { result, rerender, getComputerSettings } = setup({ enabled: false });
    await flush();
    expect(getComputerSettings).not.toHaveBeenCalled();
    expect(result.current.phase).toBe('idle');
    rerender({ enabled: true });
    expect(result.current.phase).toBe('loading');
    await flush();
    expect(result.current.phase).toBe('ready');
    expect(result.current.draft).toEqual({
      isolated: false,
      shared_enabled: false,
      root_enabled: false,
      ...NO_SIZE,
    });
    rerender({ enabled: false });
    rerender({ enabled: true });
    await flush();
    expect(getComputerSettings).toHaveBeenCalledTimes(1);
  });

  it('tracks a draft apart from the saved settings and is dirty only when they differ', async () => {
    const { result } = setup();
    await flush();
    expect(result.current.dirty).toBe(false);
    act(() => result.current.edit({ isolated: true }));
    expect(result.current.dirty).toBe(true);
    act(() => result.current.edit({ isolated: false }));
    expect(result.current.dirty).toBe(false);
  });

  it('saves the draft with the version it saw and adopts the saved settings', async () => {
    const fake = fakeApi();
    fake.getComputerSettings.mockResolvedValue(settings({ version: 4 }));
    fake.putComputerSettings.mockResolvedValue(saved({ isolated: true, version: 5 }));
    const { result } = renderHook(() =>
      useComputerSettings({ api: fake.api, agentId: 'a', enabled: true }),
    );
    await flush();
    act(() => result.current.edit({ isolated: true }));
    act(() => result.current.save());
    expect(result.current.saving).toBe(true);
    await flush();
    expect(fake.putComputerSettings).toHaveBeenCalledWith('a', {
      isolated: true,
      shared_enabled: false,
      root_enabled: false,
      expected_version: 4,
      ...NO_SIZE,
    });
    expect(result.current.saving).toBe(false);
    expect(result.current.justSaved).toBe(true);
    expect(result.current.dirty).toBe(false);
    expect(result.current.saved?.version).toBe(5);
    act(() => result.current.edit({ shared_enabled: false }));
    expect(result.current.justSaved).toBe(false);
  });

  it('sends root_enabled in the PUT body and counts it as a change under either placement', async () => {
    const { result, putComputerSettings } = setup();
    await flush();
    putComputerSettings.mockResolvedValue(saved({ root_enabled: true, version: 1 }));
    act(() => result.current.edit({ root_enabled: true }));
    expect(result.current.dirty).toBe(true);
    act(() => result.current.save());
    await flush();
    expect(putComputerSettings.mock.calls[0]?.[1]).toMatchObject({ root_enabled: true });
    expect(result.current.draft.root_enabled).toBe(true);
    expect(result.current.dirty).toBe(false);
  });

  it('ignores edits and a second save while saving', async () => {
    const { result, putComputerSettings } = setup();
    await flush();
    let release: (value: ComputerSettingsSaved) => void = () => undefined;
    putComputerSettings.mockReturnValue(new Promise((resolve) => (release = resolve)));
    act(() => result.current.edit({ isolated: true }));
    act(() => result.current.save());
    act(() => result.current.save());
    act(() => result.current.edit({ isolated: false }));
    expect(putComputerSettings).toHaveBeenCalledTimes(1);
    expect(result.current.draft.isolated).toBe(true);
    await act(async () => release(saved({ isolated: true, version: 1 })));
    expect(result.current.dirty).toBe(false);
  });

  it('keeps the draft on a failed save and retries with the same version', async () => {
    const { result, putComputerSettings } = setup();
    await flush();
    putComputerSettings.mockRejectedValueOnce(new ApiError(502, 'unknown'));
    putComputerSettings.mockResolvedValueOnce(saved({ isolated: true, version: 1 }));
    act(() => result.current.edit({ isolated: true }));
    act(() => result.current.save());
    await flush();
    expect(result.current.saveFailed).toBe(true);
    expect(result.current.draft.isolated).toBe(true);
    expect(result.current.dirty).toBe(true);
    act(() => result.current.save());
    await flush();
    expect(putComputerSettings).toHaveBeenCalledTimes(2);
    expect(putComputerSettings.mock.calls[1]?.[1]).toMatchObject({ expected_version: 0 });
    expect(result.current.saveFailed).toBe(false);
    expect(result.current.dirty).toBe(false);
  });

  it('loads the settings a 409 carries as the clean state and saves next with their version', async () => {
    const { result, putComputerSettings } = setup();
    await flush();
    const stored = settings({ isolated: true, shared_enabled: false, version: 3 });
    putComputerSettings.mockRejectedValueOnce(
      new ApiError(409, 'conflict', 'version_conflict', {
        code: 'version_conflict',
        settings: stored,
      }),
    );
    act(() => result.current.edit({ shared_enabled: true }));
    act(() => result.current.save());
    await flush();
    expect(result.current.conflicted).toBe(true);
    expect(result.current.saving).toBe(false);
    expect(result.current.saveFailed).toBe(false);
    expect(result.current.saved).toEqual(stored);
    expect(result.current.draft).toEqual({
      isolated: true,
      shared_enabled: false,
      root_enabled: false,
      ...NO_SIZE,
    });
    expect(result.current.dirty).toBe(false);
    putComputerSettings.mockResolvedValueOnce(saved({ isolated: true, version: 4 }));
    act(() => result.current.edit({ shared_enabled: true }));
    expect(result.current.conflicted).toBe(false);
    act(() => result.current.save());
    await flush();
    expect(putComputerSettings.mock.calls[1]?.[1]).toEqual({
      isolated: true,
      shared_enabled: true,
      root_enabled: false,
      expected_version: 3,
      ...NO_SIZE,
    });
  });

  it('treats a 409 without usable settings as a failed save', async () => {
    const { result, putComputerSettings } = setup();
    await flush();
    putComputerSettings.mockRejectedValueOnce(new ApiError(409, 'conflict', 'version_conflict'));
    act(() => result.current.edit({ isolated: true }));
    act(() => result.current.save());
    await flush();
    expect(result.current.conflicted).toBe(false);
    expect(result.current.saveFailed).toBe(true);
    expect(result.current.dirty).toBe(true);
  });

  it('keeps the edit on a 503 and re-sends the same body on retry', async () => {
    const { result, putComputerSettings } = setup();
    await flush();
    putComputerSettings.mockRejectedValueOnce(new ApiError(503, 'unknown'));
    putComputerSettings.mockResolvedValueOnce(saved({ isolated: true, version: 1 }));
    act(() => result.current.edit({ isolated: true }));
    act(() => result.current.save());
    await flush();
    expect(result.current.saveFailed).toBe(true);
    expect(result.current.dirty).toBe(true);
    act(() => result.current.save());
    await flush();
    expect(putComputerSettings.mock.calls[1]?.[1]).toEqual(putComputerSettings.mock.calls[0]?.[1]);
    expect(result.current.dirty).toBe(false);
  });

  it('restores the loaded values on cancel', async () => {
    const { result } = setup();
    await flush();
    act(() => result.current.edit({ isolated: true, shared_enabled: true }));
    act(() => result.current.cancel());
    expect(result.current.draft).toEqual({
      isolated: false,
      shared_enabled: false,
      root_enabled: false,
      ...NO_SIZE,
    });
    expect(result.current.dirty).toBe(false);
  });

  it('goes absent on a 404 load', async () => {
    const fake = fakeApi();
    fake.getComputerSettings.mockRejectedValueOnce(new ApiError(404, 'not_found'));
    const { result } = renderHook(() =>
      useComputerSettings({ api: fake.api, agentId: 'a', enabled: true }),
    );
    await flush();
    expect(result.current.phase).toBe('absent');
  });

  it('flags a failed load and retries it', async () => {
    const fake = fakeApi();
    fake.getComputerSettings.mockRejectedValueOnce(new ApiError(502, 'unknown'));
    const { result } = renderHook(() =>
      useComputerSettings({ api: fake.api, agentId: 'a', enabled: true }),
    );
    await flush();
    expect(result.current.phase).toBe('error');
    act(() => result.current.retry());
    await flush();
    expect(result.current.phase).toBe('ready');
    expect(fake.getComputerSettings).toHaveBeenCalledTimes(2);
  });

  it('signs out on an unauthorized load or save', async () => {
    const onUnauthorized = jest.fn();
    const { result, putComputerSettings } = setup({ onUnauthorized });
    await flush();
    putComputerSettings.mockRejectedValueOnce(new ApiError(401, 'unauthorized'));
    act(() => result.current.edit({ isolated: true }));
    act(() => result.current.save());
    await flush();
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(result.current.saveFailed).toBe(true);
  });

  describe('size', () => {
    const OWN = { isolated: true, version: 2, vcpus: 4, mem_mib: 4096, workspace_gib: 20 };

    async function ready(first = settings(OWN)) {
      const fake = fakeApi();
      fake.getComputerSettings.mockResolvedValue(first);
      const hook = renderHook(() =>
        useComputerSettings({ api: fake.api, agentId: 'a', enabled: true }),
      );
      await flush();
      return { ...fake, ...hook };
    }

    it('starts the draft from the stored size and is dirty only when it differs', async () => {
      const { result } = await ready();
      expect(result.current.draft).toMatchObject({ vcpus: 4, mem_mib: 4096, workspace_gib: 20 });
      act(() => result.current.edit({ vcpus: 6 }));
      expect(result.current.dirty).toBe(true);
      act(() => result.current.edit({ vcpus: 4 }));
      expect(result.current.dirty).toBe(false);
    });

    it('sends the edited size, with null for a cleared field', async () => {
      const { result, putComputerSettings } = await ready();
      putComputerSettings.mockResolvedValue(saved({ ...OWN, version: 3 }));
      act(() => result.current.edit({ vcpus: 6, mem_mib: null }));
      act(() => result.current.save());
      await flush();
      expect(putComputerSettings.mock.calls[0]?.[1]).toMatchObject({
        vcpus: 6,
        mem_mib: null,
        workspace_gib: 20,
        expected_version: 2,
      });
    });

    it('sends the saved size unchanged when the draft is Shared computer', async () => {
      const { result, putComputerSettings } = await ready();
      putComputerSettings.mockResolvedValue(saved({ ...OWN, isolated: false, version: 3 }));
      act(() => result.current.edit({ isolated: false, vcpus: 7 }));
      expect(result.current.dirty).toBe(true);
      act(() => result.current.save());
      await flush();
      expect(putComputerSettings.mock.calls[0]?.[1]).toMatchObject({
        isolated: false,
        vcpus: 4,
        mem_mib: 4096,
        workspace_gib: 20,
      });
    });

    it('blocks a save outside the range and does not call the server', async () => {
      const { result, putComputerSettings } = await ready();
      act(() => result.current.edit({ vcpus: 99 }));
      expect(result.current.invalid).toBe(true);
      act(() => result.current.save());
      await flush();
      expect(putComputerSettings).not.toHaveBeenCalled();
      act(() => result.current.edit({ vcpus: 8, workspace_gib: 19 }));
      expect(result.current.invalid).toBe(true);
    });

    it('keeps a size refusal apart from a retryable failure and clears it on edit', async () => {
      const { result, putComputerSettings } = await ready();
      putComputerSettings.mockRejectedValueOnce(
        new ApiError(400, 'validation', 'size_above_cap', { code: 'size_above_cap' }),
      );
      act(() => result.current.edit({ vcpus: 8 }));
      act(() => result.current.save());
      await flush();
      expect(result.current.sizeRefusal).toBe('size_above_cap');
      expect(result.current.saveFailed).toBe(false);
      expect(result.current.saving).toBe(false);
      act(() => result.current.edit({ vcpus: 5 }));
      expect(result.current.sizeRefusal).toBeNull();
    });

    it('refreshes in place without leaving the ready phase', async () => {
      const { result, getComputerSettings } = await ready();
      getComputerSettings.mockResolvedValueOnce(settings({ ...OWN, version: 3, agents_on_vm: 1 }));
      act(() => result.current.refresh());
      expect(result.current.phase).toBe('ready');
      await flush();
      expect(result.current.saved?.agents_on_vm).toBe(1);
    });

    it('keeps the live programs and agent count a save answer cannot know', async () => {
      const { result, getComputerSettings, putComputerSettings } = await ready();
      getComputerSettings.mockResolvedValueOnce(
        settings({ ...OWN, agents_on_vm: 2, programs_running: true }),
      );
      act(() => result.current.refresh());
      await flush();
      putComputerSettings.mockResolvedValueOnce(saved({ ...OWN, version: 4, vcpus: 4 }));
      act(() => result.current.edit({ vcpus: 4 }));
      act(() => result.current.save());
      await flush();
      expect(result.current.saved).toMatchObject({
        version: 4,
        vcpus: 4,
        programs_running: true,
        agents_on_vm: 2,
      });
    });

    it('refreshing a dirty form updates only the saved facts and keeps the draft', async () => {
      const { result, getComputerSettings } = await ready();
      act(() => result.current.edit({ vcpus: 5 }));
      getComputerSettings.mockResolvedValueOnce(
        settings({ ...OWN, version: 3, agents_on_vm: 1, programs_running: true, vcpus: 6 }),
      );
      act(() => result.current.refresh());
      await flush();
      expect(result.current.draft.vcpus).toBe(5);
      expect(result.current.dirty).toBe(true);
      expect(result.current.saved).toMatchObject({
        version: 3,
        agents_on_vm: 1,
        programs_running: true,
      });
    });
  });
});
