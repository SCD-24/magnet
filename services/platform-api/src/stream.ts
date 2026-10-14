import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Client } from '@connectrpc/connect';
import type { createLogger } from '@magnet/service-kit';
import type { UserDirectory } from '@magnet/guard-proto';
import pg from 'pg';
import { WebSocket, WebSocketServer } from 'ws';
import type { RawData } from 'ws';
import { fetchEvent } from './events.js';
import type { Verifier } from './routes.js';

/** Dependencies of {@link createStream}. */
export interface StreamDeps {
  verifier: Verifier;
  userDirectory: Client<typeof UserDirectory>;
  pool: pg.Pool;
  logger: ReturnType<typeof createLogger>;
  /** Builds the dedicated LISTEN client; defaults to one from `databaseUrl`. */
  listenClientFactory?: () => pg.Client;
  databaseUrl?: string;
  /** Override of {@link AUTH_TIMEOUT_MS} (tests). */
  authTimeoutMs?: number;
}

/** Handle returned by {@link createStream}. */
export interface Stream {
  onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void;
  close(): Promise<void>;
}

/** Path that accepts WebSocket upgrades. */
export const STREAM_PATH = '/v1/stream';
/** Time a client has to send its auth frame. */
export const AUTH_TIMEOUT_MS = 5000;
/** Interval between ping sweeps. */
export const PING_INTERVAL_MS = 30_000;
/** Close code for authentication failure. */
export const CLOSE_UNAUTHORIZED = 4401;
const RECONNECT_BASE_MS = 500;
const RECONNECT_MAX_MS = 30_000;
const BACKOFF_FACTOR = 2;
const CHANNEL = 'event_log';
const noop = (): void => undefined;

function parseAuthFrame(data: RawData): string | undefined {
  try {
    const f = JSON.parse(String(data)) as { type?: unknown; token?: unknown };
    return f.type === 'auth' && typeof f.token === 'string' ? f.token : undefined;
  } catch {
    return undefined;
  }
}

function parseNotice(raw: string | undefined): { id: string; user_id: string } | undefined {
  try {
    const n = JSON.parse(raw ?? '') as { id?: unknown; user_id?: unknown };
    if (typeof n.id !== 'string' || typeof n.user_id !== 'string') return undefined;
    return { id: n.id, user_id: n.user_id };
  } catch {
    return undefined;
  }
}

class StreamHub implements Stream {
  private readonly sockets = new Map<string, Set<WebSocket>>();
  private readonly alive = new WeakSet<WebSocket>();
  private readonly wss = new WebSocketServer({ noServer: true });
  private readonly pinger: NodeJS.Timeout;
  private listener: pg.Client | undefined;
  private retry: NodeJS.Timeout | undefined;
  private attempt = 0;
  private closed = false;

  constructor(private readonly deps: StreamDeps) {
    this.pinger = setInterval(() => this.sweep(), PING_INTERVAL_MS);
    this.pinger.unref();
    this.connect();
  }

  onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    if ((req.url ?? '').split('?')[0] !== STREAM_PATH) {
      socket.destroy();
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws));
  };

  private accept(ws: WebSocket): void {
    const ms = this.deps.authTimeoutMs ?? AUTH_TIMEOUT_MS;
    const timer = setTimeout(() => ws.close(CLOSE_UNAUTHORIZED, 'auth timeout'), ms);
    ws.on('error', noop);
    ws.once('close', () => clearTimeout(timer));
    ws.once('message', (data) => {
      clearTimeout(timer);
      void this.authenticate(ws, data);
    });
  }

  private async authenticate(ws: WebSocket, data: RawData): Promise<void> {
    const token = parseAuthFrame(data);
    try {
      if (token === undefined) throw new Error('bad auth frame');
      const id = await this.deps.verifier.verify(token);
      const user = await this.deps.userDirectory.ensureUser({
        issuer: id.issuer,
        subject: id.subject,
        preferredUsername: id.preferredUsername,
      });
      this.register(ws, user.userId);
    } catch {
      ws.close(CLOSE_UNAUTHORIZED, 'unauthorized');
    }
  }

  private register(ws: WebSocket, userId: string): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    const set = this.sockets.get(userId) ?? new Set<WebSocket>();
    set.add(ws);
    this.sockets.set(userId, set);
    this.alive.add(ws);
    ws.on('pong', () => this.alive.add(ws));
    ws.once('close', () => {
      set.delete(ws);
      if (set.size === 0 && this.sockets.get(userId) === set) this.sockets.delete(userId);
    });
    ws.send(JSON.stringify({ type: 'ready' }));
  }

  private sweep(): void {
    for (const set of this.sockets.values()) {
      for (const ws of set) {
        if (!this.alive.has(ws)) ws.terminate();
        else {
          this.alive.delete(ws);
          ws.ping();
        }
      }
    }
  }

  private connect(): void {
    const factory = this.deps.listenClientFactory ?? this.defaultFactory();
    if (factory === undefined || this.closed) return;
    const client = factory();
    client.on('error', () => this.reconnect(client));
    client.on('end', () => this.reconnect(client));
    client.on('notification', (m) => void this.onNotify(m.payload));
    this.listen(client).catch(() => this.reconnect(client));
  }

  private async listen(client: pg.Client): Promise<void> {
    await client.connect();
    if (!this.closed) await client.query(`LISTEN ${CHANNEL}`);
    if (this.closed) {
      client.removeAllListeners();
      client.on('error', noop);
      await client.end().catch(noop);
      return;
    }
    this.attempt = 0;
    this.listener = client;
  }

  private defaultFactory(): (() => pg.Client) | undefined {
    const url = this.deps.databaseUrl;
    return url === undefined ? undefined : () => new pg.Client({ connectionString: url });
  }

  private reconnect(client: pg.Client): void {
    if (this.listener === client) this.listener = undefined;
    client.removeAllListeners();
    client.on('error', noop);
    void client.end().catch(noop);
    if (this.closed || this.retry !== undefined) return;
    const delay = Math.min(RECONNECT_BASE_MS * BACKOFF_FACTOR ** this.attempt, RECONNECT_MAX_MS);
    this.attempt += 1;
    this.deps.logger.warn({ event: 'stream.listen_reconnect', delay }, 'listener lost');
    this.retry = setTimeout(() => {
      this.retry = undefined;
      this.connect();
    }, delay);
  }

  private async onNotify(raw: string | undefined): Promise<void> {
    const notice = parseNotice(raw);
    const set = notice && this.sockets.get(notice.user_id);
    if (!notice || !set || set.size === 0) return;
    try {
      const event = await fetchEvent(this.deps.pool, notice.user_id, notice.id);
      if (event === undefined) return;
      const frame = JSON.stringify({ type: 'event', event });
      for (const ws of set) if (ws.readyState === WebSocket.OPEN) ws.send(frame);
    } catch (err) {
      const msg = (err as Error).message;
      this.deps.logger.error({ event: 'stream.fetch_failed', err: msg }, 'fetch failed');
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.pinger);
    if (this.retry !== undefined) clearTimeout(this.retry);
    const listener = this.listener;
    this.listener = undefined;
    if (listener) {
      listener.removeAllListeners();
      listener.on('error', noop);
      await listener.end().catch(noop);
    }
    for (const ws of this.wss.clients) ws.terminate();
    this.sockets.clear();
    await new Promise<void>((done) => this.wss.close(() => done()));
  }
}

/**
 * Create the /v1/stream WebSocket hub: authenticates sockets, LISTENs on event_log and
 * forwards each new event only to its owner's sockets.
 * @param deps - verifier, user directory, pool, logger and optional listener factory.
 */
export function createStream(deps: StreamDeps): Stream {
  const hub = new StreamHub(deps);
  return { onUpgrade: hub.onUpgrade, close: () => hub.close() };
}
