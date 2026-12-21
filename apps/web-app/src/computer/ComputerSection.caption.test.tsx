import { act, fireEvent, render, screen } from '@testing-library/react';
import type {
  ComputerControlResponse,
  ComputerStatus,
  ComputerViewTicket,
} from '@magnet/api-contract';
import type { ComputerAccess } from '../computerApi';
import { settingsFixture } from './computerFixtures';
import { ComputerSection } from './ComputerSection';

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

function setup(state: ComputerStatus['state']): ComputerAccess {
  const getComputerStatus = jest.fn(async () => ({
    state,
    eta_seconds: 5,
    lock_version: 1,
  }));
  const createViewTicket = jest.fn(async (): Promise<ComputerViewTicket> => ({
    ticket: 'tk',
    expires_in: 60 as const,
  }));
  const setControl = jest.fn<Promise<ComputerControlResponse>, [string, unknown]>();
  const getComputerSettings = jest.fn(async () => settingsFixture({ shared_enabled: true }));
  return {
    api: {
      getComputerStatus,
      createViewTicket,
      setControl,
      getComputerSettings,
      putComputerSettings: jest.fn(),
      restartComputer: jest.fn(),
      deleteOwnComputer: jest.fn(),
      listPackages: jest.fn(async () => ({
        approved: [],
        offer: null,
        shared: false,
        autoReinstall: true,
      })),
      answerOffer: jest.fn(),
      forgetPackage: jest.fn(),
      setPackageSettings: jest.fn(),
      listWakes: jest.fn(async () => []),
      cancelWake: jest.fn(),
    },
    streamUrl: 'ws://h/v1/computer/stream',
    getToken: () => 'tok',
  };
}

async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function startWatching(access: ComputerAccess, handle?: string, connect = true) {
  render(
    <ComputerSection
      access={access}
      agentId="a1"
      active
      onUnauthorized={jest.fn()}
      {...(handle ? { handle } : {})}
    />,
  );
  await settle();
  fireEvent.click(screen.getByRole('button', { name: 'Watch live' }));
  await settle();
  if (connect) act(() => void FakeRfb.last?.dispatchEvent(new Event('connect')));
}

function chip(): HTMLElement {
  const found = document.querySelector<HTMLElement>('.computer-chip');
  if (!found) throw new Error('no chip on the page');
  return found;
}

beforeEach(() => {
  jest.useFakeTimers();
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeSocket;
  FakeRfb.last = undefined;
  FakeSocket.last = undefined;
});
afterEach(() => {
  jest.useRealTimers();
});

describe('ComputerSection caption', () => {
  it('names the handle in the panel caption and the expanded viewer title', async () => {
    await startWatching(setup('agent'), 'glenn-research');
    const caption = "@glenn-research's computer · view only";
    expect(screen.getByText(caption)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Expand' }));
    const dialog = screen.getByRole('dialog', { name: 'Computer view' });
    expect(dialog.querySelector('.computer-viewer-title')).toHaveTextContent(caption);
  });

  it('falls back to the plain wording when no handle is given', async () => {
    await startWatching(setup('agent'));
    expect(screen.getByText('Computer · view only')).toBeInTheDocument();
    expect(screen.queryByText(/^@.*'s computer/)).not.toBeInTheDocument();
  });

  it('names the agent inside the frame chip, so a screenshot of the frame says whose desktop it is', async () => {
    await startWatching(setup('agent'), 'glenn-research');
    expect(chip()).toHaveTextContent(/^LIVE ·\s*@glenn-research\s*· View only$/);
    expect(chip().querySelector('.computer-chip-name')).toHaveTextContent('@glenn-research');
    fireEvent.click(screen.getByRole('button', { name: 'Expand' }));
    const dialog = screen.getByRole('dialog', { name: 'Computer view' });
    expect(dialog.querySelector('.computer-chip')).toHaveTextContent(
      /^LIVE ·\s*@glenn-research\s*· View only$/,
    );
  });

  it('keeps the frame chip as it was when no handle is known', async () => {
    await startWatching(setup('agent'));
    expect(chip()).toHaveTextContent(/^LIVE · View only$/);
    expect(chip().querySelector('.computer-chip-name')).toBeNull();
  });

  it('keeps the chip out of the accessible name of the frame', async () => {
    await startWatching(setup('agent'), 'glenn-research');
    expect(chip()).toHaveAttribute('aria-hidden', 'true');
    expect(
      screen.getByRole('img', { name: "Live view of @glenn-research's computer (view only)" }),
    ).toBeInTheDocument();
  });

  it('says it is connecting while the frame is still empty, then stops', async () => {
    await startWatching(setup('agent'), 'glenn-research', false);
    expect(screen.getByText("Connecting to @glenn-research's computer…")).toBeInTheDocument();
    act(() => void FakeRfb.last?.dispatchEvent(new Event('connect')));
    expect(screen.queryByText(/Connecting to/)).not.toBeInTheDocument();
  });

  it('names the agent while its computer wakes', async () => {
    render(
      <ComputerSection
        access={setup('asleep')}
        agentId="a1"
        active
        onUnauthorized={jest.fn()}
        handle="glenn-research"
      />,
    );
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Wake and watch' }));
    expect(
      screen.getByText("Waking @glenn-research's computer. The view opens when it is ready."),
    ).toBeInTheDocument();
  });

  it('says the agent when connecting without a handle', async () => {
    await startWatching(setup('agent'), undefined, false);
    expect(screen.getByText("Connecting to the agent's computer…")).toBeInTheDocument();
  });
});

describe('ComputerSection empty-view hint (#20 tier 1)', () => {
  const hint = (owner: string) => `A black view means ${owner} has no window open yet.`;

  it('explains a black view below the live frame, naming the agent, and describes the frame', async () => {
    await startWatching(setup('agent'), 'glenn-research');
    const line = screen.getByText(hint('@glenn-research'));
    expect(line).toHaveClass('settings-help', 'computer-black-hint');
    const frame = document.querySelector('.computer-frame');
    expect(frame?.nextElementSibling).toBe(line);
    expect(frame).toHaveAttribute('aria-describedby', line.id);
    expect(line.id).not.toBe('');
    expect(screen.getByRole('img', { description: hint('@glenn-research') })).toBe(frame);
  });

  it('says the agent when no handle is known', async () => {
    await startWatching(setup('agent'));
    expect(screen.getByText(hint('the agent'))).toBeInTheDocument();
  });

  it('is not shown while connecting', async () => {
    await startWatching(setup('agent'), 'glenn-research', false);
    expect(screen.queryByText(/A black view means/)).not.toBeInTheDocument();
    expect(document.querySelector('.computer-frame')).not.toHaveAttribute('aria-describedby');
  });

  it('is not shown while asleep or waking', async () => {
    render(
      <ComputerSection access={setup('asleep')} agentId="a1" active onUnauthorized={jest.fn()} />,
    );
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Wake and watch' }));
    expect(screen.queryByText(/A black view means/)).not.toBeInTheDocument();
  });

  it('is shown once, below the frame, in the expanded viewer', async () => {
    await startWatching(setup('agent'), 'glenn-research');
    fireEvent.click(screen.getByRole('button', { name: 'Expand' }));
    const dialog = screen.getByRole('dialog', { name: 'Computer view' });
    const lines = screen.getAllByText(hint('@glenn-research'));
    expect(lines).toHaveLength(1);
    expect(dialog).toContainElement(lines[0] ?? null);
    expect(dialog.querySelector('.computer-frame')?.nextElementSibling).toBe(lines[0]);
  });
});
