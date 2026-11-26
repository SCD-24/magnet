import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import type { ComputerSettings } from '@magnet/api-contract';
import { ApiError } from '../api';
import type { ComputerApi } from '../computerApi';
import { settingsFixture } from './computerFixtures';
import { ComputerRootOption } from './ComputerRootOption';
import { useComputerSettings, type ComputerSettingsControl } from './useComputerSettings';

const STEP_UP = "Confirm it's you to turn root on.";
const VERIFIED = 'Verified. Turn on Allow root and save again.';
const AGENT = 'a1';

function control(over: Partial<ComputerSettingsControl> = {}) {
  return {
    draft: { root_enabled: true },
    saving: false,
    stepUpRequired: false,
    edit: jest.fn(),
    ...over,
  } as unknown as ComputerSettingsControl;
}

function rootStepUp(resumed = false) {
  return { agentId: AGENT, stepUp: jest.fn().mockResolvedValue(undefined), resumed };
}

describe('ComputerRootOption and the step-up', () => {
  it('offers Verify after a refused save and starts it for this agent', () => {
    const root = rootStepUp();
    render(<ComputerRootOption settings={control({ stepUpRequired: true })} root={root} />);
    expect(screen.getByText(STEP_UP)).toBeInTheDocument();
    expect(root.stepUp).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    expect(root.stepUp).toHaveBeenCalledWith({
      approvalId: '',
      agentId: AGENT,
      rootAgentId: AGENT,
    });
  });

  it('says nothing before a refusal', () => {
    render(<ComputerRootOption settings={control()} root={rootStepUp()} />);
    expect(screen.queryByText(STEP_UP)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Verify' })).toBeNull();
  });

  it('comes back saying verified until the switch is touched; the user turns it on again', () => {
    const settings = control({ draft: { root_enabled: false } as never });
    render(<ComputerRootOption settings={settings} root={rootStepUp(true)} />);
    expect(screen.getByText(VERIFIED)).toBeInTheDocument();
    expect(settings.edit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('switch', { name: 'Allow root' }));
    expect(screen.queryByText(VERIFIED)).toBeNull();
  });
});

function setup() {
  const getComputerSettings = jest.fn(async () => settingsFixture());
  const putComputerSettings = jest.fn<Promise<ComputerSettings>, [string, unknown]>();
  const api = { getComputerSettings, putComputerSettings } as unknown as ComputerApi;
  const hook = renderHook(() => useComputerSettings({ api, agentId: AGENT, enabled: true }));
  return { ...hook, putComputerSettings };
}

const flush = () =>
  act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

describe('useComputerSettings and the step-up', () => {
  it('marks a step-up refusal apart from a failed save, keeps the draft, and clears on edit', async () => {
    const { result, putComputerSettings } = setup();
    await flush();
    putComputerSettings.mockRejectedValueOnce(
      new ApiError(403, 'step_up_required', 'step_up_required'),
    );
    act(() => result.current.edit({ root_enabled: true }));
    act(() => result.current.save());
    await flush();
    expect(result.current.stepUpRequired).toBe(true);
    expect(result.current.saveFailed).toBe(false);
    expect(result.current.draft.root_enabled).toBe(true);
    act(() => result.current.edit({ root_enabled: false }));
    expect(result.current.stepUpRequired).toBe(false);
  });

  it('keeps a plain failure a failed save', async () => {
    const { result, putComputerSettings } = setup();
    await flush();
    putComputerSettings.mockRejectedValueOnce(new ApiError(502, 'unknown'));
    act(() => result.current.edit({ root_enabled: true }));
    act(() => result.current.save());
    await flush();
    expect(result.current.saveFailed).toBe(true);
    expect(result.current.stepUpRequired).toBe(false);
  });
});
