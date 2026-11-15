import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { ComputerPackages, ComputerSettings } from '@magnet/api-contract';
import type { ComputerAccess } from '../computerApi';
import { settingsFixture } from './computerFixtures';
import { ComputerSection } from './ComputerSection';

const SETTLE_TICKS = 8;
const OWN = { isolated: true, version: 2, agents_on_vm: 1 };
const PACKAGES: ComputerPackages = {
  approved: [{ name: 'jq', approvedAt: '2026-01-01T00:00:00Z' }],
  offer: null,
  shared: false,
  autoReinstall: true,
};
const WITH_OFFER: ComputerPackages = {
  ...PACKAGES,
  offer: {
    id: 'o1',
    packages: ['jq'],
    status: 'pending',
    createdAt: '2026-01-02T00:00:00Z',
    installed: [],
    failed: [],
  },
};

function setup(settings: ComputerSettings, packages: ComputerPackages = PACKAGES) {
  const restartComputer = jest.fn(async () => ({ vm_id: 'vm1', state: 'STARTING', version: 3 }));
  const listPackages = jest.fn(async () => packages);
  const status = { state: 'asleep', eta_seconds: 0, lock_version: 1 };
  const api = {
    getComputerStatus: jest.fn(async () => status),
    getComputerSettings: jest.fn(async () => settings),
    restartComputer,
    listPackages,
  };
  const access = { api, streamUrl: 'ws://h/v1/computer/stream', getToken: () => 'tok' };
  const onOpenComputer = jest.fn();
  render(
    <ComputerSection
      access={access as unknown as ComputerAccess}
      agentId="a1"
      active
      onUnauthorized={jest.fn()}
      onOpenComputer={onOpenComputer}
    />,
  );
  return { restartComputer, listPackages, onOpenComputer };
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let tick = 0; tick < SETTLE_TICKS; tick += 1) await Promise.resolve();
  });
}

/** Clicks the link and checks it opens the page in the app rather than loading `/settings/shared-computer`. */
function followLink(name: string, onOpenComputer: jest.Mock): void {
  const link = screen.getByRole('link', { name });
  expect(link).toHaveAttribute('href', '/settings/shared-computer');
  expect(fireEvent.click(link)).toBe(false);
  expect(onOpenComputer).toHaveBeenCalledTimes(1);
}

const resetButton = () => screen.getByRole('button', { name: 'Reset system disk…' });

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe('ComputerSection, agent on the shared computer', () => {
  it('has no restart and no approved packages, and links to the Computer page', async () => {
    const { listPackages, onOpenComputer } = setup(settingsFixture({ agents_on_vm: 3 }));
    await settle();
    expect(screen.queryByRole('region', { name: 'Restart' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Restart/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reset system disk…' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Approved packages' })).toBeNull();
    expect(listPackages).not.toHaveBeenCalled();
    expect(screen.getByText(/This agent works on your shared computer\./)).toBeInTheDocument();
    followLink('Shared computer settings', onOpenComputer);
  });

  it('keeps the placement and Allow root', async () => {
    setup(settingsFixture({ agents_on_vm: 3 }));
    await settle();
    expect(screen.getByRole('radio', { name: 'Shared computer' })).toBeChecked();
    expect(screen.getByRole('switch', { name: 'Allow root' })).toBeInTheDocument();
  });
});

describe('ComputerSection, agent with its own computer', () => {
  it('keeps Restart to apply, sent to the agent-scoped restart', async () => {
    const { restartComputer } = setup(settingsFixture(OWN));
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Restart to apply' }));
    await settle();
    expect(restartComputer).toHaveBeenCalledWith('a1', { confirm_stop_programs: false });
  });

  it('resets the system disk only after confirmation, with the flag on the agent route', async () => {
    const { restartComputer } = setup(settingsFixture(OWN));
    await settle();
    fireEvent.click(resetButton());
    const dialog = screen.getByRole('dialog', { name: 'Reset system disk?' });
    expect(within(dialog).getByText("This agent's computer restarts.")).toBeInTheDocument();
    expect(restartComputer).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reset system disk' }));
    await settle();
    expect(restartComputer).toHaveBeenCalledWith('a1', {
      confirm_stop_programs: false,
      reset_system_disk: true,
    });
  });

  it('sends nothing on Cancel and returns focus to the button', async () => {
    const { restartComputer } = setup(settingsFixture(OWN));
    await settle();
    resetButton().focus();
    fireEvent.click(resetButton());
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(restartComputer).not.toHaveBeenCalled();
    expect(resetButton()).toHaveFocus();
  });

  it('keeps a pending reinstall offer and links to the Computer page instead of the list', async () => {
    const { onOpenComputer } = setup(settingsFixture(OWN), WITH_OFFER);
    await settle();
    expect(
      screen.getByRole('group', {
        name: "Your computer's system disk was reset or updated. Reinstall approved packages?",
      }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Approved packages' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove jq' })).toBeNull();
    expect(screen.queryByText(/This agent works on your shared computer/)).toBeNull();
    followLink('Computer page', onOpenComputer);
  });
});
