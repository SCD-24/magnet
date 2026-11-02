import { ComputerStreamClose } from '@magnet/api-contract';
import { LiveSession, type LiveEnd, type LiveViewOptions, type View } from './liveSession';
import type { ComputerAccess } from '../computerApi';

class FakeRfb {
  static instances: FakeRfb[] = [];
  viewOnly = true;
  scaleViewport = false;
  focusOnClick = false;
  showDotCursor = false;
  private readonly listeners: Record<string, Array<(e: Event) => void>> = {};
  constructor() {
    FakeRfb.instances.push(this);
  }
  focus = jest.fn();
  addEventListener(type: string, cb: (e: Event) => void): void {
    (this.listeners[type] ??= []).push(cb);
  }
  // Like noVNC, a disconnect is reported to listeners.
  disconnect = jest.fn(() =>
    this.listeners.disconnect?.forEach((cb) => cb(new Event('disconnect'))),
  );
}

jest.mock('./rfbLoader', () => ({ loadRfb: () => Promise.resolve(FakeRfb) }));

class FakeSocket {
  static instances: FakeSocket[] = [];
  private closers: Array<(e: { code: number }) => void> = [];
  constructor(readonly url: string) {
    FakeSocket.instances.push(this);
  }
  addEventListener(_type: string, cb: (e: { code: number }) => void): void {
    this.closers.push(cb);
  }
  close = jest.fn();
  serverClose(code: number): void {
    this.closers.forEach((cb) => cb({ code }));
  }
}

type Renew = NonNullable<ComputerAccess['renew']>;
const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

let token = 'tok1';
const createViewTicket = jest.fn(async () => ({ ticket: 't', viewer_id: 'v' }));
const onEnded = jest.fn<void, [LiveEnd]>();
let views: View[] = [];

async function start(renew?: Renew): Promise<LiveSession> {
  const options = {
    access: {
      api: { createViewTicket },
      streamUrl: 'ws://x/stream',
      getToken: () => token,
      renew,
    },
    agentId: 'a1',
    state: 'agent',
    active: true,
    onWake: jest.fn(),
    onEnded,
  } as unknown as LiveViewOptions;
  const live = new LiveSession(
    document.createElement('div'),
    () => options,
    (v) => views.push(v),
  );
  live.watch();
  await flush();
  return live;
}

const last = (): FakeSocket => FakeSocket.instances[FakeSocket.instances.length - 1] as FakeSocket;

beforeEach(() => {
  FakeSocket.instances = [];
  FakeRfb.instances = [];
  views = [];
  token = 'tok1';
  createViewTicket.mockClear();
  onEnded.mockReset();
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeSocket;
});

describe('LiveSession close 4401', () => {
  it('renews once and reconnects with the fresh token on renewed', async () => {
    const renew = jest.fn<ReturnType<Renew>, []>(async () => {
      token = 'tok2';
      return 'renewed';
    });
    await start(renew);
    last().serverClose(ComputerStreamClose.sessionEnded);
    await flush();
    expect(renew).toHaveBeenCalledTimes(1);
    expect(FakeSocket.instances).toHaveLength(2);
    expect(createViewTicket).toHaveBeenCalledTimes(2);
    expect(last().url).toContain('ws://x/stream');
    expect(onEnded).not.toHaveBeenCalled();
  });

  it('ends with the session reason on rejected', async () => {
    const renew = jest.fn<ReturnType<Renew>, []>(async () => 'rejected');
    await start(renew);
    last().serverClose(ComputerStreamClose.sessionEnded);
    await flush();
    expect(onEnded).toHaveBeenCalledWith('session');
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('ends with the session reason on a second 4401 without renewing again', async () => {
    const renew = jest.fn<ReturnType<Renew>, []>(async () => 'renewed');
    await start(renew);
    last().serverClose(ComputerStreamClose.sessionEnded);
    await flush();
    last().serverClose(ComputerStreamClose.sessionEnded);
    await flush();
    expect(renew).toHaveBeenCalledTimes(1);
    expect(onEnded).toHaveBeenCalledWith('session');
  });

  it('ends as dropped, not signed out, when renewal is unavailable', async () => {
    const renew = jest.fn<ReturnType<Renew>, []>(async () => 'unavailable');
    await start(renew);
    last().serverClose(ComputerStreamClose.sessionEnded);
    await flush();
    expect(onEnded).toHaveBeenCalledWith('dropped');
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('ends with the session reason when no renew is supplied', async () => {
    await start();
    last().serverClose(ComputerStreamClose.sessionEnded);
    await flush();
    expect(onEnded).toHaveBeenCalledWith('session');
  });
});
