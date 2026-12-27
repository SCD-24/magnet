import { act, fireEvent, render, screen } from '@testing-library/react';
import type {
  ComputerControlResponse,
  ComputerStatus,
  ComputerViewTicket,
} from '@magnet/api-contract';
import { ApiError } from '../api';
import type { ComputerAccess } from '../computerApi';
import { settingsFixture } from './computerFixtures';
import { COMPUTER_DOCS_URL, ComputerSection } from './ComputerSection';
import { SLEEP_POLL_MS, WAKING_POLL_MS } from './statusPoller';
import { HIDDEN_DISCONNECT_MS } from './useLiveView';

class FakeRfb extends EventTarget {
  static last: FakeRfb | undefined;
  viewOnly = false;
  scaleViewport = false;
  focusOnClick = true;
  showDotCursor = false;
  focus = jest.fn();
  disconnect = jest.fn();
  constructor(
    readonly target: HTMLElement,
    readonly channel: FakeSocket,
  ) {
    super();
    FakeRfb.last = this;
  }
}

class FakeSocket extends EventTarget {
  static last: FakeSocket | undefined;
  close = jest.fn();
  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {
    super();
    FakeSocket.last = this;
  }
}

jest.mock('./rfbLoader', () => ({ loadRfb: async () => FakeRfb }));
const NO_PACKAGES = { approved: [], offer: null, shared: false, autoReinstall: true };

function statusLine(): HTMLElement {
  return document.querySelector<HTMLElement>('.computer-status') as HTMLElement;
}

async function closeWith(code: number): Promise<void> {
  const event = new Event('close') as Event & { code: number };
  event.code = code;
  await act(async () => {
    FakeSocket.last?.dispatchEvent(event);
    await Promise.resolve();
  });
}

function setup(first: ComputerStatus['state'], next: ComputerStatus['state'] = first) {
  const states = [first];
  const getComputerStatus = jest.fn(async () => ({
    state:
      states.length > 1
        ? (states.shift() as ComputerStatus['state'])
        : (states[0] as ComputerStatus['state']),
    eta_seconds: 5,
    lock_version: 1,
  }));
  const createViewTicket = jest.fn(async (): Promise<ComputerViewTicket> => ({
    ticket: 'tk',
    expires_in: 60 as const,
  }));
  const setControl = jest.fn<Promise<ComputerControlResponse>, [string, unknown]>();
  const getComputerSettings = jest.fn(async () => settingsFixture({ shared_enabled: true }));
  const putComputerSettings = jest.fn();
  const access: ComputerAccess = {
    api: {
      getComputerStatus,
      createViewTicket,
      setControl,
      getComputerSettings,
      putComputerSettings,
      restartComputer: jest.fn(),
      deleteOwnComputer: jest.fn(),
      listPackages: jest.fn(async () => NO_PACKAGES),
      answerOffer: jest.fn(),
      forgetPackage: jest.fn(),
      setPackageSettings: jest.fn(),
    } as unknown as ComputerAccess['api'],
    streamUrl: 'ws://h/v1/computer/stream',
    getToken: () => 'tok',
  };
  states.push(next);
  return { access, getComputerStatus, createViewTicket, setControl };
}

async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function renderSection(
  access: ComputerAccess,
  extra: { active?: boolean; onUnauthorized?: () => void } = {},
) {
  const onUnauthorized = extra.onUnauthorized ?? jest.fn();
  const view = (active: boolean) => (
    <ComputerSection access={access} agentId="a1" active={active} onUnauthorized={onUnauthorized} />
  );
  const out = render(view(extra.active ?? true));
  return { ...out, setActive: (active: boolean) => out.rerender(view(active)) };
}

async function startWatching(access: ComputerAccess, connect = false) {
  const out = renderSection(access);
  await settle();
  fireEvent.click(screen.getByRole('button', { name: 'Watch live' }));
  await settle();
  if (connect) act(() => void FakeRfb.last?.dispatchEvent(new Event('connect')));
  return out;
}

beforeEach(() => {
  jest.useFakeTimers();
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeSocket;
  FakeRfb.last = undefined;
  FakeSocket.last = undefined;
});
afterEach(() => jest.useRealTimers());

describe('ComputerSection', () => {
  it('says the view is unavailable without access', () => {
    render(<ComputerSection agentId="a" active onUnauthorized={jest.fn()} />);
    expect(screen.getByText('The computer view is not available.')).toBeInTheDocument();
  });

  it('shows the status and never wakes the computer by itself', async () => {
    const { access, createViewTicket } = setup('asleep');
    renderSection(access);
    await settle();
    expect(statusLine()).toHaveTextContent('Asleep');
    expect(screen.getByRole('button', { name: 'Wake and watch' })).toBeInTheDocument();
    expect(createViewTicket).not.toHaveBeenCalled();
  });

  it('offers Watch live when the computer runs and opens a view-only stream with a fresh ticket', async () => {
    const { access, createViewTicket } = setup('agent');
    renderSection(access);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Watch live' }));
    await settle();
    expect(createViewTicket).toHaveBeenCalledTimes(1);
    expect(FakeSocket.last?.url).toBe('ws://h/v1/computer/stream?ticket=tk&agent=a1');
    expect(FakeSocket.last?.protocols).toEqual(['binary', 'bearer.tok']);
    expect(FakeRfb.last?.viewOnly).toBe(true);
    act(() => {
      FakeRfb.last?.dispatchEvent(new Event('connect'));
    });
    expect(screen.getByRole('img', { name: /view only/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Stop watching' }));
    expect(FakeRfb.last?.disconnect).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Watch live' })).toBeInTheDocument();
  });

  it('names the viewer of its own stream when taking over, so a second tab stays view only', async () => {
    const { access, createViewTicket, setControl } = setup('agent');
    createViewTicket.mockResolvedValue({ ticket: 'tk', expires_in: 60 as const, viewer_id: 'V1' });
    setControl.mockResolvedValue({
      lock: 'user',
      lock_version: 2,
      control_requested: false,
      expires_at: 900,
    });
    await startWatching(access, true);
    fireEvent.click(screen.getByRole('button', { name: 'Take over' }));
    await settle();
    expect(setControl).toHaveBeenCalledWith('a1', {
      action: 'take_over',
      lock_version: 1,
      viewer_id: 'V1',
    });
  });

  it('wakes on request, shows waking and connects with the issued ticket', async () => {
    const { access, createViewTicket } = setup('asleep');
    renderSection(access);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Wake and watch' }));
    expect(statusLine()).toHaveTextContent('Waking up');
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
    await settle();
    expect(createViewTicket).toHaveBeenCalledTimes(1);
    expect(FakeSocket.last?.url).toContain('ticket=tk');
  });

  async function wakeHeld(read: ComputerStatus['state']) {
    const { access, createViewTicket, getComputerStatus } = setup('asleep');
    const answer = (state: ComputerStatus['state'], eta_seconds: number) =>
      getComputerStatus.mockResolvedValue({ state, eta_seconds, lock_version: 1 });
    answer('asleep', 60);
    let issue: (ticket: ComputerViewTicket) => void = () => undefined;
    createViewTicket.mockReturnValue(new Promise((resolve) => (issue = resolve)));
    renderSection(access);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Wake and watch' }));
    answer(read, 60);
    await act(async () => {
      jest.advanceTimersByTime(WAKING_POLL_MS);
      await Promise.resolve();
    });
    await settle();
    return { getComputerStatus, issue: () => issue({ ticket: 'tk', expires_in: 60 }) };
  }

  it('keeps saying waking while the stored state is still asleep, then reads the status again', async () => {
    const { getComputerStatus, issue } = await wakeHeld('asleep');
    expect(getComputerStatus).toHaveBeenCalledTimes(2);
    expect(statusLine()).toHaveTextContent('Waking up, about 60 s');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    let read: () => void = () => undefined;
    getComputerStatus.mockReturnValue(
      new Promise((resolve) => {
        read = () => resolve({ state: 'agent', eta_seconds: 0, lock_version: 1 });
      }),
    );
    issue();
    await settle();
    expect(getComputerStatus).toHaveBeenCalledTimes(3);
    expect(statusLine()).toHaveTextContent('Waking up, about 60 s');
    read();
    await settle();
    expect(statusLine()).toHaveTextContent('Agent is working');
    act(() => void FakeRfb.last?.dispatchEvent(new Event('connect')));
    expect(screen.getByRole('button', { name: 'Take over' })).toBeInTheDocument();
  });

  it('ends the wake when the computer reads offline', async () => {
    await wakeHeld('offline');
    expect(screen.getByRole('alert')).toHaveTextContent('The computer is offline.');
  });

  it.each([
    [4401, 'Your session ended'],
    [4404, 'no longer exists'],
    [4409, 'went to sleep'],
    [4429, 'Too many people'],
    [4502, 'live view failed'],
    [1006, 'disconnected'],
  ])('maps close code %s to a message', async (code, text) => {
    const onUnauthorized = jest.fn();
    const { access } = setup('agent');
    renderSection(access, { onUnauthorized });
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Watch live' }));
    await settle();
    await closeWith(code);
    expect(screen.getByRole('alert')).toHaveTextContent(text);
    expect(onUnauthorized).toHaveBeenCalledTimes(code === 4401 ? 1 : 0);
  });

  it('reports a ticket the server refuses as not ready', async () => {
    const { access, createViewTicket } = setup('agent');
    createViewTicket.mockRejectedValueOnce(new ApiError(409, 'conflict', 'computer_not_ready'));
    renderSection(access);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Watch live' }));
    await settle();
    expect(screen.getByRole('alert')).toHaveTextContent('not ready');
    expect(FakeSocket.last).toBeUndefined();
  });

  it('disconnects when the tab is left', async () => {
    const { access } = setup('agent');
    const { setActive } = await startWatching(access);
    setActive(false);
    expect(FakeRfb.last?.disconnect).toHaveBeenCalled();
    expect(FakeSocket.last?.close).toHaveBeenCalled();
  });

  it('disconnects on unmount', async () => {
    const { access } = setup('agent');
    const { unmount } = await startWatching(access);
    unmount();
    expect(FakeRfb.last?.disconnect).toHaveBeenCalled();
  });

  it('disconnects after the document stays hidden for a minute', async () => {
    const { access } = setup('agent');
    await startWatching(access);
    const hidden = jest.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      jest.advanceTimersByTime(HIDDEN_DISCONNECT_MS);
      await Promise.resolve();
    });
    expect(screen.getByRole('alert')).toHaveTextContent('background');
    hidden.mockRestore();
  });

  it('expands into a dialog that closes on Escape and keeps the connection', async () => {
    const { access } = setup('agent');
    await startWatching(access, true);
    fireEvent.click(screen.getByRole('button', { name: 'Expand' }));
    const dialog = screen.getByRole('dialog', { name: 'Computer view' });
    expect(dialog).toContainElement(FakeRfb.last?.target ?? null);
    expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus();
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(FakeRfb.last?.disconnect).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Expand' })).toBeInTheDocument();
  });

  describe('taking over opens the full-window viewer', () => {
    const lock = (holder: 'user' | 'agent', version: number) =>
      ({ lock: holder, lock_version: version, control_requested: false, expires_at: 900 }) as const;
    const viewer = () => screen.queryByRole('dialog', { name: 'Computer view' });
    async function takeOver() {
      const { access, setControl } = setup('agent');
      await startWatching(access, true);
      setControl.mockResolvedValueOnce(lock('user', 2));
      fireEvent.click(screen.getByRole('button', { name: 'Take over' }));
      await settle();
      return setControl;
    }
    it('expands on a successful take over, with Hand back in the viewer', async () => {
      await takeOver();
      expect(viewer()).toContainElement(FakeRfb.last?.target ?? null);
      expect(viewer()).toHaveTextContent('Hand back');
    });

    it('closes on a successful hand back and focuses Take over', async () => {
      const setControl = await takeOver();
      expect(viewer()).toBeInTheDocument();
      setControl.mockResolvedValueOnce(lock('agent', 3));
      fireEvent.click(screen.getByRole('button', { name: 'Hand back' }));
      await settle();
      expect(viewer()).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Take over' })).toHaveFocus();
    });

    it('stays open with the failure banner when the hand back fails', async () => {
      const setControl = await takeOver();
      setControl.mockRejectedValueOnce(new ApiError(500, 'unknown'));
      fireEvent.click(screen.getByRole('button', { name: 'Hand back' }));
      await settle();
      expect(viewer()).toHaveTextContent("Couldn't hand back");
    });
  });

  it("says agent computers aren't available yet, with a docs link and no controls", async () => {
    const { access, createViewTicket } = setup('asleep');
    (access.api.getComputerStatus as jest.Mock).mockResolvedValue({
      state: 'offline',
      eta_seconds: 0,
      lock_version: 0,
      available: false,
    });
    renderSection(access);
    await settle();
    expect(
      screen.getByText(/Agent computers aren't available on this deployment yet\./),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Learn more in the docs' })).toHaveAttribute(
      'href',
      COMPUTER_DOCS_URL,
    );
    expect(screen.queryByRole('button', { name: 'Wake and watch' })).not.toBeInTheDocument();
    expect(statusLine()).toBeNull();
    expect(createViewTicket).not.toHaveBeenCalled();
  });

  it('shows the Shared files button when given a callback', async () => {
    const { access } = setup('asleep');
    const onOpenSharedFiles = jest.fn();
    render(
      <ComputerSection
        access={access}
        agentId="a"
        active
        onUnauthorized={jest.fn()}
        onOpenSharedFiles={onOpenSharedFiles}
      />,
    );
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Shared files' }));
    expect(onOpenSharedFiles).toHaveBeenCalled();
  });

  describe('when the computer wakes under an ended view', () => {
    function report(access: ComputerAccess, state: ComputerStatus['state']): void {
      (access.api.getComputerStatus as jest.Mock).mockResolvedValue({
        state,
        eta_seconds: 0,
        lock_version: 1,
      });
    }

    async function watchThenEnd(access: ComputerAccess, code: number): Promise<void> {
      await startWatching(access);
      report(access, 'asleep');
      await closeWith(code);
      await settle();
    }

    async function pollNext(access: ComputerAccess, state: ComputerStatus['state']) {
      report(access, state);
      await act(async () => {
        jest.advanceTimersByTime(SLEEP_POLL_MS);
        await Promise.resolve();
      });
      await settle();
    }

    it('watches again once when an asleep view sees the computer run', async () => {
      const { access, createViewTicket } = setup('agent');
      await watchThenEnd(access, 4409);
      expect(statusLine()).toHaveTextContent('Asleep');
      expect(createViewTicket).toHaveBeenCalledTimes(1);
      await pollNext(access, 'agent');
      expect(createViewTicket).toHaveBeenCalledTimes(2);
      await closeWith(4409);
      await pollNext(access, 'agent');
      expect(createViewTicket).toHaveBeenCalledTimes(2);
    });

    it('stays ended when the view ended for another reason', async () => {
      const { access, createViewTicket } = setup('agent');
      await watchThenEnd(access, 4502);
      await pollNext(access, 'asleep');
      await pollNext(access, 'agent');
      expect(createViewTicket).toHaveBeenCalledTimes(1);
    });

    it('does not open a view that was never watched', async () => {
      const { access, createViewTicket } = setup('asleep');
      renderSection(access);
      await settle();
      await pollNext(access, 'agent');
      expect(createViewTicket).not.toHaveBeenCalled();
    });
  });
});
