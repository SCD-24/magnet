import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ComputerSettings, ComputerStatus, OwnComputer } from '@magnet/api-contract';
import type { ComputerAccess, ComputerApi } from '../computerApi';
import { savedFixture, settingsFixture } from './computerFixtures';
import { ComputerPlacement } from './ComputerPlacement';
import { ComputerSection } from './ComputerSection';
import { SLEEP_POLL_MS } from './statusPoller';

const SETTLE_TICKS = 8;
const ASLEEP: ComputerStatus = { state: 'asleep', eta_seconds: 0, lock_version: 0 };
const OWN: OwnComputer = { state: 'asleep', last_active_at: 1_700_000_000 };
const WITH_OWN: ComputerStatus = { ...ASLEEP, own_computer: OWN };
const NOTICE = /^Its own computer is still kept \(asleep, last used .+\)$/;

async function settle(): Promise<void> {
  await act(async () => {
    for (let tick = 0; tick < SETTLE_TICKS; tick += 1) await Promise.resolve();
  });
}

/** Mounts the Computer tab with a fake API whose status reads are counted. */
function mountSection(first: ComputerSettings = settingsFixture()) {
  const getComputerStatus = jest.fn<Promise<ComputerStatus>, [string]>(async () => ASLEEP);
  const api = {
    getComputerStatus,
    getComputerSettings: jest.fn(async () => first),
    listPackages: jest.fn(),
  };
  const access = { api, streamUrl: 'ws://h/v1/computer/stream', getToken: () => 'tok' };
  render(
    <ComputerSection
      access={access as unknown as ComputerAccess}
      agentId="a1"
      active
      onUnauthorized={jest.fn()}
    />,
  );
  return { getComputerStatus };
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe('ComputerSection status polling', () => {
  it('reads the status once when the tab opens and once per poll period', async () => {
    const { getComputerStatus } = mountSection();
    await settle();
    expect(getComputerStatus).toHaveBeenCalledTimes(1);
    await act(async () => {
      jest.advanceTimersByTime(SLEEP_POLL_MS);
    });
    await settle();
    expect(getComputerStatus).toHaveBeenCalledTimes(2);
  });
});

/** Mounts the placement alone with the status it is given and a refresh to count. */
function mountPlacement(first: ComputerSettings, status: ComputerStatus | null) {
  const getComputerStatus = jest.fn();
  const putComputerSettings = jest.fn();
  const api = {
    getComputerSettings: jest.fn(async () => first),
    putComputerSettings,
    getComputerStatus,
  } as unknown as ComputerApi;
  const refreshStatus = jest.fn();
  const view = (shown: ComputerStatus | null) => (
    <ComputerPlacement
      api={api}
      agentId="a1"
      handle="@bot"
      active
      status={shown}
      refreshStatus={refreshStatus}
      onUnauthorized={jest.fn()}
    />
  );
  const { rerender } = render(view(status));
  const show = (next: ComputerStatus | null) => rerender(view(next));
  return { getComputerStatus, putComputerSettings, refreshStatus, show };
}

const notice = () => screen.queryByText(NOTICE);
const radio = (name: string) => screen.getByRole('radio', { name });

describe('ComputerPlacement from the passed status', () => {
  it('shows the loading state and makes no status request of its own', async () => {
    const { getComputerStatus } = mountPlacement(settingsFixture(), null);
    expect(screen.getByRole('status')).toHaveTextContent('Loading computer settings…');
    await settle();
    expect(radio('Shared computer')).toBeChecked();
    expect(notice()).toBeNull();
    expect(getComputerStatus).not.toHaveBeenCalled();
  });

  it('shows no notice on the shared computer when the status has no own computer', async () => {
    mountPlacement(settingsFixture(), ASLEEP);
    await settle();
    expect(radio('Shared computer')).toBeChecked();
    expect(notice()).toBeNull();
  });

  it('shows no notice while the saved placement is its own computer', async () => {
    mountPlacement(settingsFixture({ isolated: true }), WITH_OWN);
    await settle();
    expect(radio('Its own computer')).toBeChecked();
    expect(notice()).toBeNull();
  });

  it('shows the leftover notice once the passed status reports an own computer', async () => {
    const { show } = mountPlacement(settingsFixture(), ASLEEP);
    await settle();
    expect(notice()).toBeNull();
    show(WITH_OWN);
    expect(notice()).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete its own computer' })).toBeInTheDocument();
  });

  it("calls the tab's refresh once after a placement save", async () => {
    const { putComputerSettings, refreshStatus } = mountPlacement(settingsFixture(), ASLEEP);
    await settle();
    expect(refreshStatus).not.toHaveBeenCalled();
    putComputerSettings.mockResolvedValueOnce(savedFixture({ isolated: true, version: 1 }));
    fireEvent.click(radio('Its own computer'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await settle();
    expect(screen.getByRole('status')).toHaveTextContent('Saved.');
    expect(refreshStatus).toHaveBeenCalledTimes(1);
  });
});
