import { openStream } from './stream';

class FakeSocket {
  static instances: FakeSocket[] = [];
  sent: string[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((m: { data: string }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.instances.push(this);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.closed = true;
  }
}

const onEvent = jest.fn();
const onAuthError = jest.fn();
const onReconnect = jest.fn();
const BACKOFF_FIRST_MS = 500;
const READY = JSON.stringify({ type: 'ready' });
const event = (id: string): string => JSON.stringify({ type: 'event', event: { id } });

type RenewResult = 'renewed' | 'rejected' | 'unavailable';
let token = 'tok';
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

function open(
  onTokenChange?: (cb: () => void) => () => void,
  renew?: () => Promise<RenewResult>,
): () => void {
  return openStream({
    url: 'ws://x/v1/stream',
    getToken: () => token,
    renew,
    onEvent,
    onAuthError,
    onReconnect,
    onTokenChange,
  });
}

beforeEach(() => {
  jest.useFakeTimers();
  FakeSocket.instances = [];
  token = 'tok';
  onEvent.mockReset();
  onAuthError.mockReset();
  onReconnect.mockReset();
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeSocket;
});

afterEach(() => jest.useRealTimers());

describe('openStream', () => {
  it('sends the auth frame on open and forwards events', () => {
    open();
    const socket = FakeSocket.instances[0];
    socket.onopen?.();
    expect(JSON.parse(socket.sent[0])).toEqual({ type: 'auth', token: 'tok' });
    socket.onmessage?.({ data: READY });
    socket.onmessage?.({ data: JSON.stringify({ type: 'event', event: { id: 'E1' } }) });
    socket.onmessage?.({ data: 'not json' });
    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(onEvent).toHaveBeenCalledWith({ id: 'E1' });
  });

  it('reconnects with growing, capped backoff', () => {
    open();
    FakeSocket.instances[0].onclose?.({ code: 1006 });
    jest.advanceTimersByTime(499);
    expect(FakeSocket.instances).toHaveLength(1);
    jest.advanceTimersByTime(1);
    expect(FakeSocket.instances).toHaveLength(2);
    FakeSocket.instances[1].onclose?.({ code: 1006 });
    jest.advanceTimersByTime(999);
    expect(FakeSocket.instances).toHaveLength(2);
    jest.advanceTimersByTime(1);
    expect(FakeSocket.instances).toHaveLength(3);
    for (let i = 0; i < 10; i += 1) {
      FakeSocket.instances[FakeSocket.instances.length - 1].onclose?.({ code: 1006 });
      jest.advanceTimersByTime(15000);
    }
    expect(FakeSocket.instances).toHaveLength(13);
  });

  it('resets the backoff after ready', () => {
    open();
    FakeSocket.instances[0].onclose?.({ code: 1006 });
    jest.advanceTimersByTime(500);
    FakeSocket.instances[1].onmessage?.({ data: READY });
    FakeSocket.instances[1].onclose?.({ code: 1006 });
    jest.advanceTimersByTime(500);
    expect(FakeSocket.instances).toHaveLength(3);
  });

  it('calls onReconnect when a later connection is ready, not the first', () => {
    open();
    FakeSocket.instances[0].onmessage?.({ data: READY });
    expect(onReconnect).not.toHaveBeenCalled();
    FakeSocket.instances[0].onclose?.({ code: 1006 });
    jest.advanceTimersByTime(500);
    FakeSocket.instances[1].onmessage?.({ data: READY });
    expect(onReconnect).toHaveBeenCalledTimes(1);
  });

  it('sends the last event id as after when reconnecting, and not before any event', () => {
    open();
    const first = FakeSocket.instances[0];
    first.onopen?.();
    expect(JSON.parse(first.sent[0])).toEqual({ type: 'auth', token: 'tok' });
    first.onmessage?.({ data: READY });
    first.onmessage?.({ data: event('E1') });
    first.onmessage?.({ data: event('E3') });
    first.onmessage?.({ data: event('E2') });
    first.onclose?.({ code: 1006 });
    jest.advanceTimersByTime(500);
    const second = FakeSocket.instances[1];
    second.onopen?.();
    expect(JSON.parse(second.sent[0])).toEqual({ type: 'auth', token: 'tok', after: 'E3' });
  });

  it('does not reload after a reconnect that resumed from the last event id', () => {
    open();
    const first = FakeSocket.instances[0];
    first.onopen?.();
    first.onmessage?.({ data: READY });
    first.onmessage?.({ data: event('E1') });
    first.onclose?.({ code: 1006 });
    jest.advanceTimersByTime(500);
    const second = FakeSocket.instances[1];
    second.onopen?.();
    second.onmessage?.({ data: event('E2') });
    second.onmessage?.({ data: JSON.stringify({ type: 'ready', replayed: 1 }) });
    expect(onEvent).toHaveBeenLastCalledWith({ id: 'E2' });
    expect(onReconnect).not.toHaveBeenCalled();
  });

  it('calls onReconnect on resync and resumes from nothing afterwards', () => {
    open();
    const first = FakeSocket.instances[0];
    first.onopen?.();
    first.onmessage?.({ data: READY });
    first.onmessage?.({ data: event('E1') });
    first.onclose?.({ code: 1006 });
    jest.advanceTimersByTime(500);
    const second = FakeSocket.instances[1];
    second.onopen?.();
    second.onmessage?.({ data: JSON.stringify({ type: 'ready', replayed: 0 }) });
    expect(onReconnect).not.toHaveBeenCalled();
    second.onmessage?.({ data: JSON.stringify({ type: 'resync' }) });
    expect(onReconnect).toHaveBeenCalledTimes(1);
    second.onclose?.({ code: 1006 });
    jest.advanceTimersByTime(500);
    const third = FakeSocket.instances[2];
    third.onopen?.();
    expect(JSON.parse(third.sent[0])).toEqual({ type: 'auth', token: 'tok' });
  });

  it('calls onReconnect on a live resync of the first connection too', () => {
    open();
    FakeSocket.instances[0].onmessage?.({ data: READY });
    FakeSocket.instances[0].onmessage?.({ data: JSON.stringify({ type: 'resync' }) });
    expect(onReconnect).toHaveBeenCalledTimes(1);
  });

  it('still reloads on a reconnect against a server that does not report replayed', () => {
    open();
    const first = FakeSocket.instances[0];
    first.onopen?.();
    first.onmessage?.({ data: READY });
    first.onmessage?.({ data: event('E1') });
    first.onclose?.({ code: 1006 });
    jest.advanceTimersByTime(500);
    FakeSocket.instances[1].onopen?.();
    FakeSocket.instances[1].onmessage?.({ data: READY });
    expect(onReconnect).toHaveBeenCalledTimes(1);
  });

  it('keeps a ready socket open on token renewal but cuts a pending backoff short', () => {
    let renewed: () => void = () => undefined;
    const off = jest.fn();
    const close = open((cb) => {
      renewed = cb;
      return off;
    });
    FakeSocket.instances[0].onmessage?.({ data: READY });
    renewed();
    expect(FakeSocket.instances).toHaveLength(1);
    expect(FakeSocket.instances[0].closed).toBe(false);
    FakeSocket.instances[0].onclose?.({ code: 1006 });
    renewed();
    expect(FakeSocket.instances).toHaveLength(2);
    FakeSocket.instances[0].onclose?.({ code: 1000 });
    jest.advanceTimersByTime(60000);
    expect(FakeSocket.instances).toHaveLength(2);
    renewed();
    expect(FakeSocket.instances).toHaveLength(3);
    expect(FakeSocket.instances[1].closed).toBe(true);
    close();
    expect(off).toHaveBeenCalled();
  });

  it.each([
    [4401, 1],
    [4403, 0],
  ])('does not reconnect after %s (auth errors reported: %s)', (code, authErrors) => {
    open();
    FakeSocket.instances[0].onclose?.({ code });
    jest.advanceTimersByTime(60000);
    expect(onAuthError).toHaveBeenCalledTimes(authErrors);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('stops reconnecting once closed', () => {
    const close = open();
    close();
    expect(FakeSocket.instances[0].closed).toBe(true);
    FakeSocket.instances[0].onclose?.({ code: 1000 });
    jest.advanceTimersByTime(60000);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  describe('4401 with renew', () => {
    const renewWith = (result: RenewResult): jest.Mock<Promise<RenewResult>, []> =>
      jest.fn(async () => {
        if (result === 'renewed') token = 'new';
        return result;
      });

    it('renews once, then opens a socket that sends the new token', async () => {
      const renew = renewWith('renewed');
      open(undefined, renew);
      FakeSocket.instances[0].onclose?.({ code: 4401 });
      await flush();
      expect(renew).toHaveBeenCalledTimes(1);
      expect(FakeSocket.instances).toHaveLength(2);
      FakeSocket.instances[1].onopen?.();
      expect(JSON.parse(FakeSocket.instances[1].sent[0]).token).toBe('new');
      expect(onAuthError).not.toHaveBeenCalled();
    });

    it('reports an auth error when 4401 repeats before ready', async () => {
      const renew = renewWith('renewed');
      open(undefined, renew);
      FakeSocket.instances[0].onclose?.({ code: 4401 });
      await flush();
      FakeSocket.instances[1].onclose?.({ code: 4401 });
      await flush();
      jest.advanceTimersByTime(60000);
      expect(renew).toHaveBeenCalledTimes(1);
      expect(onAuthError).toHaveBeenCalledTimes(1);
      expect(FakeSocket.instances).toHaveLength(2);
    });

    it('renews again when a 4401 follows a non-auth close after a renewal', async () => {
      const renew = renewWith('renewed');
      open(undefined, renew);
      FakeSocket.instances[0].onclose?.({ code: 4401 });
      await flush();
      FakeSocket.instances[1].onclose?.({ code: 1006 });
      jest.advanceTimersByTime(60000);
      FakeSocket.instances[2].onclose?.({ code: 4401 });
      await flush();
      expect(renew).toHaveBeenCalledTimes(2);
      expect(FakeSocket.instances).toHaveLength(4);
      expect(onAuthError).not.toHaveBeenCalled();
    });

    it('allows another renewal once the server was ready', async () => {
      const renew = renewWith('renewed');
      open(undefined, renew);
      FakeSocket.instances[0].onclose?.({ code: 4401 });
      await flush();
      FakeSocket.instances[1].onmessage?.({ data: READY });
      FakeSocket.instances[1].onclose?.({ code: 4401 });
      await flush();
      expect(renew).toHaveBeenCalledTimes(2);
      expect(FakeSocket.instances).toHaveLength(3);
      expect(onAuthError).not.toHaveBeenCalled();
    });

    it('reports an auth error without reconnecting when renewal is rejected', async () => {
      open(undefined, renewWith('rejected'));
      FakeSocket.instances[0].onclose?.({ code: 4401 });
      await flush();
      jest.advanceTimersByTime(60000);
      expect(onAuthError).toHaveBeenCalledTimes(1);
      expect(FakeSocket.instances).toHaveLength(1);
    });

    it('backs off and reconnects when renewal is unavailable', async () => {
      open(undefined, renewWith('unavailable'));
      FakeSocket.instances[0].onclose?.({ code: 4401 });
      await flush();
      expect(FakeSocket.instances).toHaveLength(1);
      jest.advanceTimersByTime(500);
      expect(FakeSocket.instances).toHaveLength(2);
      expect(onAuthError).not.toHaveBeenCalled();
    });

    it('opens no duplicate socket when another connect happened while renewing', async () => {
      let resolve: (r: RenewResult) => void = () => undefined;
      const renew = jest.fn(() => new Promise<RenewResult>((r) => (resolve = r)));
      let changed: () => void = () => undefined;
      open((cb) => {
        changed = cb;
        return () => undefined;
      }, renew);
      FakeSocket.instances[0].onclose?.({ code: 4401 });
      changed();
      expect(FakeSocket.instances).toHaveLength(2);
      resolve('renewed');
      await flush();
      expect(FakeSocket.instances).toHaveLength(2);
    });

    it('opens nothing when the consumer closed the stream while renewing', async () => {
      const close = open(undefined, renewWith('renewed'));
      FakeSocket.instances[0].onclose?.({ code: 4401 });
      close();
      await flush();
      expect(FakeSocket.instances).toHaveLength(1);
    });
  });
});

describe('alive frames', () => {
  const alive = (taskId: unknown): string => JSON.stringify({ type: 'alive', taskId });
  const onAlive = jest.fn();
  const onSubAgents = jest.fn();
  beforeEach(() => {
    onAlive.mockReset();
    onSubAgents.mockReset();
  });

  function opened(): FakeSocket {
    openStream({
      url: 'ws://x',
      getToken: () => token,
      onEvent,
      onAuthError,
      onReconnect,
      onAlive,
      onSubAgents,
    });
    const socket = FakeSocket.instances[0];
    socket.onmessage?.({ data: READY });
    return socket;
  }

  it('reports the task id and nothing else', () => {
    const socket = opened();
    socket.onmessage?.({ data: alive('T1') });
    expect(onAlive).toHaveBeenCalledWith('T1');
    expect(onEvent).not.toHaveBeenCalled();
    expect(onReconnect).not.toHaveBeenCalled();
    expect(onSubAgents).not.toHaveBeenCalled();
  });

  it("also reports a frame repeated for a waiting task as that task's sub-agents notice, and a queued one", () => {
    const socket = opened();
    socket.onmessage?.({ data: JSON.stringify({ type: 'alive', taskId: 'T1', subAgents: true }) });
    socket.onmessage?.({ data: JSON.stringify({ type: 'alive', taskId: 'T2', subAgents: 'yes' }) });
    socket.onmessage?.({ data: JSON.stringify({ type: 'alive', taskId: 'T3', queued: true }) });
    socket.onmessage?.({ data: JSON.stringify({ type: 'alive', taskId: 'T4', queued: 'yes' }) });
    expect(onAlive.mock.calls).toEqual([['T1'], ['T2'], ['T3', true], ['T4']]);
    expect(onSubAgents.mock.calls).toEqual([['T1']]);
  });

  it('ignores a missing or non-string task id', () => {
    const socket = opened();
    for (const taskId of [undefined, 7, null, {}]) socket.onmessage?.({ data: alive(taskId) });
    expect(onAlive).not.toHaveBeenCalled();
  });

  it('works for a caller without onAlive', () => {
    open();
    const socket = FakeSocket.instances[0];
    expect(() => socket.onmessage?.({ data: alive('T1') })).not.toThrow();
  });

  it('does not move the resume cursor', () => {
    const socket = opened();
    socket.onmessage?.({ data: event('E5') });
    socket.onmessage?.({ data: alive('T1') });
    socket.onclose?.({ code: 1006 });
    jest.advanceTimersByTime(BACKOFF_FIRST_MS);
    const resumed = FakeSocket.instances[1];
    resumed.onopen?.();
    expect(JSON.parse(resumed.sent[0])).toEqual({ type: 'auth', token: 'tok', after: 'E5' });
  });
});
