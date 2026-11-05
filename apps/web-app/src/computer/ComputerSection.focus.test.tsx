import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ComputerControlResponse } from '@magnet/api-contract';
import type { ComputerAccess } from '../computerApi';
import type { StreamHandlers } from '../stream';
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
  constructor() {
    super();
    FakeRfb.last = this;
  }
}

jest.mock('./rfbLoader', () => ({ loadRfb: async () => FakeRfb }));

const viewer = () => screen.queryByRole('dialog', { name: 'Computer view' });

async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

/** A section that is watching and then taken over, with the stream's handlers captured. */
async function drive() {
  const setControl = jest.fn<Promise<ComputerControlResponse>, [string, unknown]>();
  setControl.mockResolvedValueOnce({
    lock: 'user',
    lock_version: 2,
    control_requested: false,
    expires_at: 900,
  });
  const access = {
    api: {
      getComputerStatus: jest.fn(async () => ({ state: 'agent', eta_seconds: 5, lock_version: 1 })),
      createViewTicket: jest.fn(async () => ({ ticket: 'tk', expires_in: 60 as const })),
      setControl,
      getComputerSettings: jest.fn(async () => settingsFixture({ shared_enabled: true })),
      listPackages: jest.fn(async () => ({ approved: [], offer: null, shared: false })),
    },
    streamUrl: 'ws://h/v1/computer/stream',
    getToken: () => 'tok',
  } as unknown as ComputerAccess;
  let handlers: StreamHandlers | undefined;
  const stream = (given: StreamHandlers) => {
    handlers = given;
    return jest.fn();
  };
  render(
    <ComputerSection
      access={access}
      agentId="a1"
      active
      handle="bot"
      stream={stream}
      onUnauthorized={jest.fn()}
    />,
  );
  await settle();
  fireEvent.click(screen.getByRole('button', { name: 'Watch live' }));
  await settle();
  act(() => void FakeRfb.last?.dispatchEvent(new Event('connect')));
  fireEvent.click(screen.getByRole('button', { name: 'Take over' }));
  await settle();
  const push = (payload: Record<string, unknown>) =>
    act(() => handlers?.onEvent({ id: 'e', type: 'computer.control_changed', payload }));
  return { push };
}

beforeEach(() => {
  jest.useFakeTimers();
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = class extends EventTarget {
    close = jest.fn();
  };
  FakeRfb.last = undefined;
});
afterEach(() => jest.useRealTimers());

describe('ComputerSection focus with the full-window viewer', () => {
  it('closes the viewer and shows the notice when control returns by itself', async () => {
    const { push } = await drive();
    expect(viewer()).toBeInTheDocument();
    push({ agent_id: 'a1', from: 'user', to: 'agent', version: 3, reason: 'idle_timeout' });
    expect(viewer()).not.toBeInTheDocument();
    expect(screen.getByText(/Control returned to @bot/)).toBeVisible();
    expect(document.querySelector('.computer-status')).toHaveFocus();
  });

  it('keeps Expand while only watching unaffected by a lock change elsewhere', async () => {
    const { push } = await drive();
    fireEvent.click(screen.getByRole('button', { name: 'Hand back' }));
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Expand' }));
    push({ agent_id: 'a1', from: 'agent', to: 'agent', version: 5, reason: 'noop' });
    expect(viewer()).toBeInTheDocument();
  });

  it('puts focus on Hand back when the auto-opened viewer is closed while driving', async () => {
    await drive();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(viewer()).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hand back' })).toHaveFocus();
  });
});
