import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { ApiError } from '../api';
import { SharedComputerPage } from './SharedComputerPage';
import { makeShared, statusFixture } from './sharedComputer-harness';

const SETTLE_TICKS = 8;
const PROGRAMS = /Background programs will stop and will not restart/;
const REFUSALS: [string, RegExp][] = [
  ['restart_input_held', /Someone holds the computer or a handoff is pending/],
  ['restart_tasks_unfinished', /still has unfinished work/],
  ['restart_programs_running', /started since you looked/],
  ['restart_in_progress', /The computer is already restarting/],
  ['restart_conflict', /The computer changed while checking/],
];

async function settle(): Promise<void> {
  await act(async () => {
    for (let tick = 0; tick < SETTLE_TICKS; tick += 1) await Promise.resolve();
  });
}

async function renderPage(shared = makeShared()) {
  render(<SharedComputerPage api={shared} onUnauthorized={jest.fn()} onBack={jest.fn()} />);
  await screen.findByRole('region', { name: 'Restart computer' });
  return shared;
}

const restartButton = () => screen.getByRole('button', { name: /^Restart(ing…| computer)$/ });
const resetButton = () => screen.getByRole('button', { name: 'Reset system disk…' });
const notice = () => screen.getByTestId('computer-restart-notice');

describe('SharedComputerPage restart', () => {
  it('warns that every agent restarts and sends confirm false when no programs run', async () => {
    const shared = await renderPage();
    expect(screen.getByText('All 2 agents on this computer will restart.')).toBeInTheDocument();
    fireEvent.click(restartButton());
    await settle();
    expect(shared.restartComputer).toHaveBeenCalledWith({ confirm_stop_programs: false });
    expect(notice()).toHaveTextContent('Restarting the computer.');
    expect(notice()).not.toHaveTextContent('new size');
    expect(shared.getSharedComputer).toHaveBeenCalledTimes(2);
  });

  it('stays off until the programs box is ticked, then sends confirm true', async () => {
    const shared = await renderPage(makeShared(statusFixture({ programs_running: true })));
    const box = screen.getByRole('checkbox', { name: PROGRAMS });
    expect(box).toBeRequired();
    expect(restartButton()).toBeDisabled();
    fireEvent.click(box);
    fireEvent.click(restartButton());
    await settle();
    expect(shared.restartComputer).toHaveBeenCalledWith({ confirm_stop_programs: true });
  });

  it.each(REFUSALS)('says what %s means', async (code, text) => {
    const shared = makeShared();
    shared.restartComputer.mockRejectedValueOnce(new ApiError(409, 'conflict', code, { code }));
    await renderPage(shared);
    fireEvent.click(restartButton());
    await settle();
    expect(notice()).toHaveTextContent(text);
    expect(restartButton()).toBeEnabled();
  });

  it('is disabled while restarting', async () => {
    const shared = makeShared();
    let finish = (): void => undefined;
    shared.restartComputer.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve({ vm_id: 'vm-shared', state: 'STARTING', version: 5 });
      }),
    );
    await renderPage(shared);
    fireEvent.click(restartButton());
    expect(restartButton()).toBeDisabled();
    expect(restartButton()).toHaveTextContent('Restarting…');
    expect(resetButton()).toBeDisabled();
    finish();
    await settle();
    expect(restartButton()).toBeEnabled();
    expect(restartButton()).toHaveFocus();
  });

  it('can be operated with the keyboard alone', async () => {
    const shared = await renderPage(makeShared(statusFixture({ programs_running: true })));
    const box = screen.getByRole('checkbox', { name: PROGRAMS });
    box.focus();
    expect(box).toHaveFocus();
    fireEvent.click(box);
    restartButton().focus();
    expect(restartButton()).toHaveFocus();
    fireEvent.click(restartButton());
    await settle();
    expect(shared.restartComputer).toHaveBeenCalledTimes(1);
  });
});

/** Opens the reset dialog the way a keyboard user does: focus the button, then press it. */
function openReset(): HTMLElement {
  resetButton().focus();
  fireEvent.click(resetButton());
  return screen.getByRole('dialog', { name: 'Reset system disk?' });
}

describe('SharedComputerPage reset system disk', () => {
  it('says exactly what a reset does', async () => {
    await renderPage();
    const dialog = openReset();
    for (const line of [
      'The system is replaced with a fresh copy from the image.',
      'Installed packages are removed. Approved packages reinstall when the automatic reinstall switch is on.',
      "Files in each agent's home folder and browser logins are kept.",
      'All agents on this computer restart.',
      'Background programs stop.',
    ]) {
      expect(within(dialog).getByText(line)).toBeInTheDocument();
    }
  });

  it('sends nothing until confirmed, then sends reset_system_disk and returns focus', async () => {
    const shared = await renderPage();
    const dialog = openReset();
    expect(shared.restartComputer).not.toHaveBeenCalled();
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reset system disk' }));
    await settle();
    expect(shared.restartComputer).toHaveBeenCalledWith({
      confirm_stop_programs: false,
      reset_system_disk: true,
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(notice()).toHaveTextContent('Restarting the computer.');
    expect(notice()).not.toHaveTextContent('new size');
    expect(resetButton()).toHaveFocus();
  });

  it('cancel sends nothing and returns focus to the button', async () => {
    const shared = await renderPage();
    const dialog = openReset();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(shared.restartComputer).not.toHaveBeenCalled();
    expect(resetButton()).toHaveFocus();
  });

  it('needs the programs tick while programs run and sends it along', async () => {
    const shared = await renderPage(makeShared(statusFixture({ programs_running: true })));
    const dialog = openReset();
    const confirm = within(dialog).getByRole('button', { name: 'Reset system disk' });
    expect(confirm).toBeDisabled();
    fireEvent.click(within(dialog).getByRole('checkbox', { name: PROGRAMS }));
    fireEvent.click(confirm);
    await settle();
    expect(shared.restartComputer).toHaveBeenCalledWith({
      confirm_stop_programs: true,
      reset_system_disk: true,
    });
  });

  it.each(REFUSALS)('shows the %s refusal', async (code, text) => {
    const shared = makeShared();
    shared.restartComputer.mockRejectedValueOnce(new ApiError(409, 'conflict', code, { code }));
    await renderPage(shared);
    const dialog = openReset();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reset system disk' }));
    await settle();
    expect(notice()).toHaveTextContent(text);
    expect(resetButton()).toHaveFocus();
  });
});
