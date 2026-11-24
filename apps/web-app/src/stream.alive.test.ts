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
const READY = JSON.stringify({ type: 'ready' });
let token = 'tok';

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

describe('alive frames', () => {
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

  it('passes a retrying or slow status on, with the queued flag', () => {
    const socket = opened();
    const retrying = { kind: 'retrying', attempt: 2, maxAttempts: 6, delayMs: 30000 };
    const slow = { kind: 'slow', waitingMs: 180000 };
    const frame = (taskId: string, extra: object) =>
      JSON.stringify({ type: 'alive', taskId, ...extra });
    socket.onmessage?.({ data: frame('T1', { status: retrying }) });
    socket.onmessage?.({ data: frame('T2', { status: slow }) });
    socket.onmessage?.({ data: frame('T3', { status: retrying, queued: true }) });
    expect(onAlive.mock.calls).toEqual([
      ['T1', false, retrying],
      ['T2', false, slow],
      ['T3', true, retrying],
    ]);
  });

  it('drops an invalid status and reports a plain frame', () => {
    const socket = opened();
    const bad = [{ kind: 'bogus' }, { kind: 'retrying', attempt: 0, maxAttempts: 6 }, 'x', null];
    for (const status of bad) {
      const data = JSON.stringify({ type: 'alive', taskId: 'T1', status });
      expect(() => socket.onmessage?.({ data })).not.toThrow();
    }
    expect(onAlive.mock.calls).toEqual(bad.map(() => ['T1']));
  });
});
