import { createPool } from '@magnet/db';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { WebSocket } from 'ws';
import { afterAll, beforeAll, expect } from 'vitest';
import { createStream } from './stream.js';
import type { Stream } from './stream.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

const SHORT_TIMEOUT_MS = 50;

export interface StreamHarness {
  pool: pg.Pool;
  url: () => string;
  login: (user: string) => Promise<WebSocket>;
}

export function closeCode(ws: WebSocket): Promise<number> {
  return new Promise((resolve) => ws.once('close', (code) => resolve(code)));
}

export function nextFrame(
  ws: WebSocket,
): Promise<{ type: string; event?: { id: string; text?: string } }> {
  return new Promise((resolve) => ws.once('message', (d) => resolve(JSON.parse(String(d)))));
}

/** Registers hooks serving createStream over a real socket; call at module top level. */
export function useStreamServer(users: { a: string; b: string }): StreamHarness {
  const databaseUrl = process.env.DATABASE_URL;
  const pool = createPool(databaseUrl ?? 'postgres://unused@localhost/unused');
  // The hub reads as platform_api_reader, as in production; `pool` seeds rows as the migrator.
  const readerPool = createPool(databaseUrl ?? 'postgres://unused@localhost/unused');
  readerPool.on('connect', (c) => void c.query('SET ROLE platform_api_reader'));
  let stream: Stream;
  let server: HttpServer;
  let url: string;

  beforeAll(async () => {
    const logger = createLogger('test', 'silent');
    stream = createStream({
      verifier: stubVerifier,
      userDirectory: stubDirectory({ a: users.a, b: users.b }),
      pool: databaseUrl === undefined ? pool : readerPool,
      logger,
      authTimeoutMs: SHORT_TIMEOUT_MS,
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
