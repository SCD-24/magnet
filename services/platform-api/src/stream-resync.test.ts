import { EventEmitter } from 'node:events';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLOSE_SLOW_CONSUMER,
  createStream,
  sendFrame,
  STREAM_MAX_BUFFERED_BYTES,
} from './stream.js';
import type { FrameSink, Stream } from './stream.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

const USER = '01J00000000000000000000000';
const RECONNECT_WAIT_MS = 2000;
const QUIET_MS = 100;

function fakeListener(connect: () => Promise<void> = () => Promise.resolve()) {
  return Object.assign(new EventEmitter(), {
    connect: vi.fn(connect),
    query: vi.fn(() => Promise.resolve()),
    end: vi.fn(() => Promise.resolve()),
  });
}

describe('sendFrame backpressure', () => {
  function sink(bufferedAmount: number, readyState: number = WebSocket.OPEN) {
    return { bufferedAmount, readyState, send: vi.fn(), close: vi.fn() };
  }

  it('sends while the buffer is within the limit', () => {
    const ws = sink(STREAM_MAX_BUFFERED_BYTES);
    expect(sendFrame(ws as unknown as FrameSink, { type: 'ready' })).toBe(true);
    expect(ws.send).toHaveBeenCalledWith('{"type":"ready"}');
    expect(ws.close).not.toHaveBeenCalled();
  });

  it('closes 4408 slow consumer instead of sending past the limit', () => {
    const ws = sink(STREAM_MAX_BUFFERED_BYTES + 1);
    expect(sendFrame(ws as unknown as FrameSink, { type: 'event' })).toBe(false);
    expect(ws.send).not.toHaveBeenCalled();
    expect(ws.close).toHaveBeenCalledWith(CLOSE_SLOW_CONSUMER, 'slow consumer');
    expect(CLOSE_SLOW_CONSUMER).toBe(4408);
  });

  it('does nothing for a socket that is not open', () => {
    const ws = sink(STREAM_MAX_BUFFERED_BYTES + 1, WebSocket.CLOSING);
    expect(sendFrame(ws as unknown as FrameSink, { type: 'event' })).toBe(false);
    expect(ws.send).not.toHaveBeenCalled();
    expect(ws.close).not.toHaveBeenCalled();
  });
});

describe('stream resync after a listener outage', () => {
  let stream: Stream | undefined;
  let server: HttpServer | undefined;

  afterEach(async () => {
    await stream?.close();
    await server?.close();
  });

  it('sends resync to every socket once LISTEN is back, not before', async () => {
    const first = fakeListener();
    let finish: () => void = () => undefined;
    const second = fakeListener(() => new Promise<void>((resolve) => (finish = resolve)));
    const factory = vi
      .fn<() => pg.Client>()
      .mockReturnValueOnce(first as unknown as pg.Client)
      .mockReturnValue(second as unknown as pg.Client);
    const logger = createLogger('test', 'silent');
    stream = createStream({
      verifier: stubVerifier,
      userDirectory: stubDirectory({ a: USER, b: USER }),
      pool: {} as pg.Pool,
      logger,
      listenClientFactory: factory,
    });
    server = await startHttpServer({
      service: 'platform-api',
      port: 0,
      host: '127.0.0.1',
      logger,
      handler: (_req, res) => res.end(),
      onUpgrade: stream.onUpgrade,
    });
    const sockets: { ws: WebSocket; frames: { type: string }[] }[] = [];
    for (const name of ['a', 'b']) {
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/v1/stream`);
      const frames: { type: string }[] = [];
      ws.on('message', (d) => frames.push(JSON.parse(String(d))));
      await new Promise((resolve) => ws.once('open', resolve));
      ws.send(JSON.stringify({ type: 'auth', token: `good-${name}` }));
      await vi.waitFor(() => expect(frames).toEqual([{ type: 'ready', replayed: 0 }]));
      sockets.push({ ws, frames });
    }
    await vi.waitFor(() => expect(first.query).toHaveBeenCalled());

    first.emit('end');
    await vi.waitFor(() => expect(second.connect).toHaveBeenCalled(), {
      timeout: RECONNECT_WAIT_MS,
    });
    await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
    for (const { frames } of sockets) expect(frames.map((f) => f.type)).toEqual(['ready']);

    finish();
    for (const { frames } of sockets) {
      await vi.waitFor(() => expect(frames.map((f) => f.type)).toEqual(['ready', 'resync']));
    }
    for (const { ws } of sockets) ws.close();
  });
});
