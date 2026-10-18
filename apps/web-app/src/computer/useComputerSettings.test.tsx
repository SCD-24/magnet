import { act, renderHook } from '@testing-library/react';
import type { ComputerSettings, ComputerSettingsSaved } from '@magnet/api-contract';
import { ApiError } from '../api';
import type { ComputerApi } from '../computerApi';
import { useComputerSettings } from './useComputerSettings';

function settings(over: Partial<ComputerSettings> = {}): ComputerSettings {
  return { isolated: false, shared_enabled: false, version: 0, ...over };
}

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
    expect(result.current.draft).toEqual({ isolated: false, shared_enabled: false });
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
      expected_version: 4,
    });
    expect(result.current.saving).toBe(false);
    expect(result.current.justSaved).toBe(true);
    expect(result.current.dirty).toBe(false);
    expect(result.current.saved?.version).toBe(5);
    act(() => result.current.edit({ shared_enabled: false }));
    expect(result.current.justSaved).toBe(false);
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
    expect(result.current.draft).toEqual({ isolated: true, shared_enabled: false });
    expect(result.current.dirty).toBe(false);
    putComputerSettings.mockResolvedValueOnce(saved({ isolated: true, version: 4 }));
    act(() => result.current.edit({ shared_enabled: true }));
    expect(result.current.conflicted).toBe(false);
    act(() => result.current.save());
    await flush();
    expect(putComputerSettings.mock.calls[1]?.[1]).toEqual({
      isolated: true,
      shared_enabled: true,
      expected_version: 3,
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
    expect(result.current.draft).toEqual({ isolated: false, shared_enabled: false });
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
});
