import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ComputerSettings, ComputerViewState } from '@magnet/api-contract';
import { ApiError } from '../api';
import type { ComputerApi } from '../computerApi';
import { savedFixture, settingsFixture } from './computerFixtures';
import { ComputerPlacement } from './ComputerPlacement';

const SETTLE_TICKS = 8;
const RUNNING = { isolated: true, version: 2, agents_on_vm: 1 };

function setup(first: ComputerSettings, after: ComputerSettings = first) {
  const getComputerSettings = jest
    .fn<Promise<ComputerSettings>, [string]>()
    .mockResolvedValueOnce(first)
    .mockResolvedValue(after);
  const restartComputer = jest.fn<
    Promise<{ vm_id: string; state: string; version: number }>,
    [string, unknown]
  >(async () => ({
    vm_id: 'vm1',
    state: 'STARTING',
    version: 3,
  }));
  const putComputerSettings = jest.fn<Promise<unknown>, [string, unknown]>();
  const api = {
    getComputerSettings,
    restartComputer,
    putComputerSettings,
    getComputerStatus: jest.fn(async () => ({ state: 'agent', eta_seconds: 0, lock_version: 0 })),
  } as unknown as ComputerApi;
  const onRestarted = jest.fn();
  const placement = (computerState?: ComputerViewState) => (
    <ComputerPlacement
      api={api}
      agentId="a1"
      handle="@bot"
      active
      computerState={computerState}
      onRestarted={onRestarted}
      onUnauthorized={jest.fn()}
    />
  );
  const { rerender } = render(placement('agent'));
  const showState = (state: ComputerViewState) => rerender(placement(state));
  return { restartComputer, getComputerSettings, putComputerSettings, onRestarted, showState };
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let tick = 0; tick < SETTLE_TICKS; tick += 1) await Promise.resolve();
  });
}

const button = (name = 'Restart to apply') => screen.getByRole('button', { name });

describe('ComputerRestart', () => {
  it('is not shown while no agent is on a computer', async () => {
    setup(settingsFixture({ isolated: true }));
    await settle();
    expect(screen.queryByRole('button', { name: /^Restart/ })).not.toBeInTheDocument();
  });

  it('restarts with confirm false when no programs run, announces it and reads the settings again', async () => {
    const { restartComputer, getComputerSettings } = setup(settingsFixture(RUNNING));
    await settle();
    fireEvent.click(button());
    await settle();
    expect(restartComputer).toHaveBeenCalledWith('a1', { confirm_stop_programs: false });
    expect(screen.getByRole('status')).toHaveTextContent('Restarting the computer.');
    expect(getComputerSettings).toHaveBeenCalledTimes(2);
    expect(button()).toHaveFocus();
  });

  it('shows the computer restarting, then reads the settings again once it is back', async () => {
    const { getComputerSettings, onRestarted, showState } = setup(settingsFixture(RUNNING));
    await settle();
    fireEvent.click(button());
    await settle();
    expect(onRestarted).toHaveBeenCalledTimes(1);
    showState('waking');
    await settle();
    expect(getComputerSettings).toHaveBeenCalledTimes(2);
    showState('agent');
    await settle();
    expect(getComputerSettings).toHaveBeenCalledTimes(3);
  });

  it('forgets the restart message once the computer is back', async () => {
    const { showState } = setup(settingsFixture(RUNNING));
    await settle();
    fireEvent.click(button());
    await settle();
    showState('waking');
    await settle();
    expect(screen.getByRole('status')).toHaveTextContent('Restarting the computer.');
    showState('agent');
    await settle();
    expect(screen.queryByText(/Restarting the computer/)).not.toBeInTheDocument();
  });

  it('mentions the new size only on an own computer', async () => {
    setup(settingsFixture(RUNNING));
    await settle();
    fireEvent.click(button());
    await settle();
    expect(screen.getByRole('status')).toHaveTextContent('The new size applies when it is back.');
  });

  it('does not mention a size when a shared computer restarts', async () => {
    setup(settingsFixture({ agents_on_vm: 3 }));
    await settle();
    fireEvent.click(button('Restart computer'));
    await settle();
    expect(screen.getByRole('status')).toHaveTextContent('Restarting the computer.');
    expect(screen.getByRole('status')).not.toHaveTextContent('new size');
  });

  it('uses the plain wording on a shared computer and warns that every agent restarts', async () => {
    setup(settingsFixture({ agents_on_vm: 3 }));
    await settle();
    expect(button('Restart computer')).toBeEnabled();
    expect(screen.getByText('All 3 agents on this computer will restart.')).toBeInTheDocument();
  });

  it('does not warn about other agents on an isolated computer', async () => {
    setup(settingsFixture({ ...RUNNING, agents_on_vm: 3 }));
    await settle();
    expect(screen.queryByText(/agents on this computer will restart/)).not.toBeInTheDocument();
  });

  it('stays off until the programs checkbox is ticked, then sends confirm true', async () => {
    const { restartComputer } = setup(settingsFixture({ ...RUNNING, programs_running: true }));
    await settle();
    const box = screen.getByRole('checkbox', {
      name: /Background programs will stop and will not restart/,
    });
    expect(box).toBeRequired();
    expect(button()).toBeDisabled();
    fireEvent.click(box);
    expect(button()).toBeEnabled();
    fireEvent.click(button());
    await settle();
    expect(restartComputer).toHaveBeenCalledWith('a1', { confirm_stop_programs: true });
  });

  it('is off while the form has unsaved changes', async () => {
    setup(settingsFixture(RUNNING));
    await settle();
    fireEvent.click(screen.getByRole('radio', { name: 'Shared computer' }));
    expect(button()).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(button()).toBeEnabled();
  });

  it.each([
    ['restart_input_held', /Someone holds the computer or a handoff is pending/],
    ['restart_tasks_unfinished', /still has unfinished work/],
    ['restart_programs_running', /started since you looked/],
    ['restart_in_progress', /The computer is already restarting/],
    ['restart_conflict', /Try again/],
  ])('says what %s means in plain words', async (code, text) => {
    const { restartComputer } = setup(settingsFixture(RUNNING));
    await settle();
    restartComputer.mockRejectedValueOnce(new ApiError(409, 'conflict', code, { code }));
    fireEvent.click(button());
    await settle();
    expect(screen.getByRole('status')).toHaveTextContent(text);
    expect(button()).toBeEnabled();
  });

  it('shows the programs box after the server reports programs started since', async () => {
    const { restartComputer } = setup(
      settingsFixture(RUNNING),
      settingsFixture({ ...RUNNING, programs_running: true }),
    );
    await settle();
    restartComputer.mockRejectedValueOnce(
      new ApiError(409, 'conflict', 'restart_programs_running', {}),
    );
    fireEvent.click(button());
    await settle();
    expect(screen.getByRole('checkbox', { name: /Background programs/ })).toBeInTheDocument();
    expect(button()).toBeDisabled();
  });

  it('keeps the programs box and the section after a save whose answer cannot know them', async () => {
    const { putComputerSettings } = setup(settingsFixture({ ...RUNNING, programs_running: true }));
    await settle();
    putComputerSettings.mockResolvedValue(savedFixture({ isolated: false, version: 3 }));
    fireEvent.click(screen.getByRole('radio', { name: 'Shared computer' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await settle();
    expect(putComputerSettings).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('checkbox', { name: /Background programs/ })).toBeRequired();
    expect(button('Restart computer')).toBeDisabled();
  });

  it('leaves an unsaved edit alone when an ordinary wake ends', async () => {
    const { getComputerSettings, showState } = setup(settingsFixture(RUNNING));
    await settle();
    showState('waking');
    fireEvent.click(screen.getByRole('radio', { name: 'Shared computer' }));
    showState('agent');
    await settle();
    expect(screen.getByRole('radio', { name: 'Shared computer' })).toBeChecked();
    expect(getComputerSettings).toHaveBeenCalledTimes(1);
  });

  it('can be operated with the keyboard alone', async () => {
    const { restartComputer } = setup(settingsFixture({ ...RUNNING, programs_running: true }));
    await settle();
    const box = screen.getByRole('checkbox', { name: /Background programs/ });
    box.focus();
    expect(box).toHaveFocus();
    fireEvent.click(box);
    button().focus();
    expect(button()).toHaveFocus();
    fireEvent.click(button());
    await settle();
    expect(restartComputer).toHaveBeenCalledTimes(1);
  });
});
