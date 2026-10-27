/*
 * platform-api wiring of the agent-message E2E (re-exported from agent-message-e2e-db-harness.ts):
 * the real `createRoutes` and `createStream` over one HTTP server, reading as the
 * platform_api_reader pool. Never imported by production code (excluded from the build).
 */
import type { Client } from '@connectrpc/connect';
import type { Agents } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { createRoutes } from '../../../../services/platform-api/src/routes.js';
import { createStream } from '../../../../services/platform-api/src/stream.js';
import type { Stream } from '../../../../services/platform-api/src/stream.js';
import {
  stubAgents,
  stubDirectory,
  stubVerifier,
} from '../../../../services/platform-api/src/test-helpers.js';

/** Short names of the platform-api test users: bearer `good-u` is U, `good-v` is V. */
export type PlatformUser = 'u' | 'v';

/** A parsed thread-history page. */
export interface ThreadEventsPage {
  status: number;
  /** Raw body text (assert it does not contain secrets). */
  raw: string;
  events: { id: string; type: string; text?: string; [k: string]: unknown }[];
  nextAfter: string | null;
}

/** One `/v1/stream` frame: `{ type: 'event', event }` (event.text is set for agent messages). */
export interface StreamFrame {
  type: string;
  event?: { id: string; type?: string; text?: string; [k: string]: unknown };
}

/** An open authenticated `/v1/stream` socket collecting its frames. */
export interface StreamCapture {
  /** Every frame received after `ready`, parsed. */
  frames: StreamFrame[];
  /** Resolve with the first (existing or future) frame matching `pred`. */
  waitForFrame(pred: (f: StreamFrame) => boolean, timeoutMs?: number): Promise<StreamFrame>;
  close(): void;
}

/** Platform-api wired against the reader pool. */
export interface PlatformHarness {
  baseUrl: string;
  /** GET /v1/threads/{id}/events as `user` (query like `limit=1&after=...`). */
  getThreadEvents(user: PlatformUser, threadId: string, query?: string): Promise<ThreadEventsPage>;
  /** Open `/v1/stream` as `user`, authenticate and wait for `ready`. */
  openStream(user: PlatformUser): Promise<StreamCapture>;
  close(): Promise<void>;
}

interface MinimalWs {
  send(data: string): void;
  close(): void;
  addEventListener(type: string, fn: (e: { data?: unknown }) => void): void;
}

/** The part of the E2E fixtures the platform harness needs (structural: see `E2eFixtures`). */
export interface PlatformUsers {
  u: { id: string; agents: { x: { id: string } } };
  v: { id: string };
}

/**
 * Open `/v1/stream` on a local platform-api, authenticate with `token` and wait for `ready`.
 * @param port - the HTTP server's port on 127.0.0.1.
 * @param token - the bearer token sent in the auth frame.
 * @param sockets - collects the socket so the caller can close it later.
 */
export async function openStreamCapture(
  port: number,
  token: string,
  sockets: MinimalWs[] = [],
): Promise<StreamCapture> {
  // Node >= 22 ships a global WebSocket client; avoids a direct `ws` dependency in this package.
  const WS = (globalThis as unknown as { WebSocket: new (u: string) => MinimalWs }).WebSocket;
  const ws = new WS(`ws://127.0.0.1:${port}/v1/stream`);
  sockets.push(ws);
  const frames: StreamFrame[] = [];
  const waiters: (() => void)[] = [];
  let ready: () => void = () => undefined;
  const isReady = new Promise<void>((resolve) => (ready = resolve));
  ws.addEventListener('message', (e) => {
    const frame = JSON.parse(String(e.data)) as StreamFrame;
    if (frame.type === 'ready') return ready();
    frames.push(frame);
    waiters.forEach((w) => w());
  });
  ws.addEventListener('open', () => ws.send(JSON.stringify({ type: 'auth', token })));
  await isReady;
  return {
    frames,
    close: () => ws.close(),
    async waitForFrame(pred, timeoutMs = 20_000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const hit = frames.find(pred);
        if (hit) return hit;
        if (Date.now() > deadline) throw new Error('timed out waiting for a stream frame');
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
          setTimeout(resolve, 100);
        });
      }
    },
  };
}

/**
 * Start platform-api's real `createRoutes` and `createStream` on one HTTP server, reading as the
 * `reader` pool (role platform_api_reader) with a stub verifier (`good-u` / `good-v`) and
 * directory. The stream LISTENs on `url`.
 */
export async function startPlatformHarness(
  reader: pg.Pool,
  url: string,
  fx: PlatformUsers,
): Promise<PlatformHarness> {
  const logger = createLogger('e2e', 'silent');
  const userDirectory = stubDirectory({ u: fx.u.id, v: fx.v.id }, fx.u.agents.x.id);
  const agents = stubAgents(() => ({})) as Client<typeof Agents>;
  const stream: Stream = createStream({
    ...{ verifier: stubVerifier, userDirectory, pool: reader, logger, databaseUrl: url },
  });
  const server: HttpServer = await startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger,
    handler: createRoutes({
      ...{ verifier: stubVerifier, userDirectory, agents, pool: reader },
      webOrigin: 'https://app.example',
    }),
    onUpgrade: stream.onUpgrade,
  });
  const baseUrl = `http://127.0.0.1:${server.port}`;
  const sockets: MinimalWs[] = [];
  return {
    baseUrl,
    async getThreadEvents(user, threadId, query = '') {
      const target = `${baseUrl}/v1/threads/${threadId}/events${query ? `?${query}` : ''}`;
      const res = await fetch(target, { headers: { authorization: `Bearer good-${user}` } });
      const raw = await res.text();
      const body = res.ok ? (JSON.parse(raw) as Partial<ThreadEventsPage>) : {};
      const { events = [], nextAfter = null } = body;
      return { status: res.status, raw, events, nextAfter };
    },
    openStream: (user) => openStreamCapture(server.port, `good-${user}`, sockets),
    async close() {
      sockets.forEach((s) => s.close());
      await stream.close();
      await server.close();
    },
  };
}
