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

/** Renders the section with the agent's handle (or none) and opens a live view. */
async function startWatching(access: ComputerAccess, handle?: string): Promise<void> {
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
  act(() => void FakeRfb.last?.dispatchEvent(new Event('connect')));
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
});
