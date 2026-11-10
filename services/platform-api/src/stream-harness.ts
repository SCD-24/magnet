import { EventEmitter } from 'node:events';
import { createPool } from '@magnet/db';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { WebSocket } from 'ws';
import { afterAll, afterEach, beforeAll, expect, vi } from 'vitest';
import { createStream } from './stream.js';
import type { Stream, StreamDeps } from './stream.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

const SHORT_TIMEOUT_MS = 50;

export interface StreamHarness {
  pool: pg.Pool;
  url: () => string;
  login: (user: string) => Promise<WebSocket>;
  /** Replaces the stub verifier/directory/logger for the current test; reset after each test. */
  override: (o: StreamOverrides) => void;
}

/** Per-test replacements of the harness stubs. */
export type StreamOverrides = Partial<Pick<StreamDeps, 'verifier' | 'userDirectory' | 'logger'>>;

/** EventEmitter stand-in for the dedicated LISTEN client; records each LISTEN query. */
export function fakeListener() {
  return Object.assign(new EventEmitter(), {
    connect: vi.fn(() => Promise.resolve()),
    query: vi.fn(() => Promise.resolve()),
    end: vi.fn(() => Promise.resolve()),
  });
}

export function closeCode(ws: WebSocket): Promise<number> {
  return new Promise((resolve) => ws.once('close', (code) => resolve(code)));
}

export function closeInfo(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) =>
    ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() })),
  );
}

export function nextFrame(
  ws: WebSocket,
): Promise<{ type: string; event?: { id: string; text?: string } }> {
  return new Promise((resolve) => ws.once('message', (d) => resolve(JSON.parse(String(d)))));
}

/** Registers hooks serving createStream over a real socket; call at module top level. */
export function useStreamServer(
  users: { a: string; b: string },
  listenClientFactory?: () => pg.Client,
): StreamHarness {
  const databaseUrl = process.env.DATABASE_URL;
  const pool = createPool(databaseUrl ?? 'postgres://unused@localhost/unused');
  // The hub reads as platform_api_reader, as in production; `pool` seeds rows as the migrator.
  const readerPool = createPool(databaseUrl ?? 'postgres://unused@localhost/unused');
  readerPool.on('connect', (c) => void c.query('SET ROLE platform_api_reader'));
  let stream: Stream;
  let server: HttpServer;
  let url: string;
  let overrides: StreamOverrides = {};
  afterEach(() => {
    overrides = {};
  });

  beforeAll(async () => {
    const logger = createLogger('test', 'silent');
    const directory = stubDirectory({ a: users.a, b: users.b });
    stream = createStream({
      get verifier() {
        return overrides.verifier ?? stubVerifier;
      },
      get userDirectory() {
        return overrides.userDirectory ?? directory;
      },
      get logger() {
        return overrides.logger ?? logger;
      },
      pool: databaseUrl === undefined ? pool : readerPool,
      authTimeoutMs: SHORT_TIMEOUT_MS,
      ...(listenClientFactory === undefined ? {} : { listenClientFactory }),
      ...(databaseUrl === undefined ? {} : { databaseUrl }),
    });
    server = await startHttpServer({
      service: 'platform-api',
      port: 0,
      host: '127.0.0.1',
      logger,
      handler: (_req, res) => res.end(),
      onUpgrade: stream.onUpgrade,
    });
    url = `ws://127.0.0.1:${server.port}/v1/stream`;
  });

  afterAll(async () => {
    await stream.close();
    await server.close();
    await pool.end();
    await readerPool.end();
  });

  return {
    pool,
    url: () => url,
    override: (o) => {
      overrides = o;
    },
    login: async (user) => {
      const ws = new WebSocket(url);
      await new Promise((resolve) => ws.once('open', resolve));
      const ready = nextFrame(ws);
      ws.send(JSON.stringify({ type: 'auth', token: `good-${user}` }));
      expect((await ready).type).toBe('ready');
      return ws;
    },
  };
}
