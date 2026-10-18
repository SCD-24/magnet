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
const event = (id: string): string => JSON.stringify({ type: 'event', event: { id } });

function open(onTokenChange?: (cb: () => void) => () => void): () => void {
  return openStream({
    url: 'ws://x/v1/stream',
    getToken: () => 'tok',
    onEvent,
    onAuthError,
    onReconnect,
    onTokenChange,
  });
}

beforeEach(() => {
  jest.useFakeTimers();
  FakeSocket.instances = [];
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

  it('reopens the socket when the token is renewed', () => {
    let renewed: () => void = () => undefined;
    const off = jest.fn();
    const close = open((cb) => {
      renewed = cb;
      return off;
    });
    renewed();
    expect(FakeSocket.instances).toHaveLength(2);
    expect(FakeSocket.instances[0].closed).toBe(true);
    FakeSocket.instances[0].onclose?.({ code: 1000 });
    jest.advanceTimersByTime(60000);
    expect(FakeSocket.instances).toHaveLength(2);
    close();
    expect(off).toHaveBeenCalled();
  });

  it('reports 4401 as an auth error and does not reconnect', () => {
    open();
    FakeSocket.instances[0].onclose?.({ code: 4401 });
    jest.advanceTimersByTime(60000);
    expect(onAuthError).toHaveBeenCalledTimes(1);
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
});
