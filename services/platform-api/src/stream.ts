import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { AuthError } from '@magnet/service-kit';
import type { createLogger } from '@magnet/service-kit';
import type { UserDirectory } from '@magnet/guard-proto';
import pg from 'pg';
import { decodeTime } from 'ulid';
import { WebSocket, WebSocketServer } from 'ws';
import type { RawData } from 'ws';
import { AccountGateError, assertAccountApproved } from './account-gate.js';
import type { AccountGateCode } from './account-gate.js';
import { AccountWatch } from './account-watch.js';
import { AliveRelay } from './alive-relay.js';
import { fetchEvent, listEventsAfter } from './events.js';
import type { ThreadItem } from './events.js';
import type { Verifier } from './routes.js';
import { ALIVE_CHANNEL, parseAlive, parseNotice } from './stream-alive.js';
import { ensureUserRequest, parseAuthFrame } from './stream-auth.js';
import type { TokenIdentity } from './stream-auth.js';
import { STREAM_MAX_PAYLOAD_BYTES, sendFrame } from './stream-frame.js';

export { CLOSE_SLOW_CONSUMER, STREAM_MAX_BUFFERED_BYTES, sendFrame } from './stream-frame.js';
export type { FrameSink } from './stream-frame.js';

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
/** Close code for a server-side failure while authenticating (not the client's fault). */
export const CLOSE_INTERNAL = 1011;
/** Most events replayed to a client resuming with `after`; a bigger gap answers `resync`. */
export const STREAM_REPLAY_MAX = 500;
/** Oldest `after` cursor (by its ULID time) that is still replayed; older answers `resync`. */
export const STREAM_REPLAY_WINDOW_MS = 86_400_000;
const RECONNECT_BASE_MS = 500;
const RECONNECT_MAX_MS = 30_000;
const BACKOFF_FACTOR = 2;
const CHANNEL = 'event_log';
const MS_PER_SECOND = 1000;
const noop = (): void => undefined;
const CLOSE_FORBIDDEN = 4403;

type AuthStage = 'verify' | 'ensureUser' | 'register';

/** Whether events after this cursor can still be replayed (valid ULID, inside the window). */
function replayable(after: string): boolean {
  try {
    return Date.now() - decodeTime(after) <= STREAM_REPLAY_WINDOW_MS;
  } catch {
    return false;
  }
}

class StreamHub implements Stream {
  private readonly sockets = new Map<string, Set<WebSocket>>();
  private readonly alive = new WeakSet<WebSocket>();
  private readonly relay = new AliveRelay<WebSocket>(sendFrame);
  /** Live items held back for sockets that are still replaying. */
  private readonly buffers = new WeakMap<WebSocket, ThreadItem[]>();
  /** Replaying sockets that saw a listener outage meanwhile, so must resync once live. */
  private readonly outaged = new WeakSet<WebSocket>();
  /** Ids replayed to each socket (bounded by {@link STREAM_REPLAY_MAX}); live duplicates are dropped. */
  private readonly replayed = new WeakMap<WebSocket, Set<string>>();
  private readonly wss = new WebSocketServer({
    noServer: true,
    maxPayload: STREAM_MAX_PAYLOAD_BYTES,
  });
  private readonly pinger: NodeJS.Timeout;
  /** Closes the open sockets of accounts that stopped being approved. */
  private readonly watch: AccountWatch;
  private listener: pg.Client | undefined;
  private retry: NodeJS.Timeout | undefined;
  private attempt = 0;
  private closed = false;
  /** Set when the LISTEN connection was lost: events may have been missed until it is back. */
  private outage = false;

  constructor(private readonly deps: StreamDeps) {
    this.pinger = setInterval(() => this.sweep(), PING_INTERVAL_MS);
    this.pinger.unref();
    this.watch = new AccountWatch(deps, 'stream.recheck_failed');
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
    const timer = setTimeout(() => {
      this.deps.logger.warn(
        { event: 'stream.auth_rejected', reason: 'auth_timeout' },
        'auth rejected',
      );
      ws.close(CLOSE_UNAUTHORIZED, 'auth timeout');
    }, ms);
    ws.on('error', noop);
    ws.once('close', () => clearTimeout(timer));
    ws.once('message', (data) => {
      clearTimeout(timer);
      void this.authenticate(ws, data);
    });
  }

  private async authenticate(ws: WebSocket, data: RawData): Promise<void> {
    const auth = parseAuthFrame(data);
    if (auth === undefined) {
      this.reject(ws, 'bad_frame', 'unauthorized');
      return;
    }
    const id = await this.step(ws, 'verify', () => this.deps.verifier.verify(auth.token));
    if (id === undefined) return;
    const user = await this.step(ws, 'ensureUser', () =>
      ensureUserRequest(this.deps.userDirectory, id),
    );
    if (user === undefined || !this.gate(ws, user.status)) return;
    this.watchAccount(ws, user.userId, id);
    await this.step(ws, 'register', () => this.register(ws, user.userId, auth.after));
  }

  /** Account-approval gate; false (socket closed 4403) when the account may not connect. */
  private gate(ws: WebSocket, status: string): boolean {
    try {
      assertAccountApproved(status);
      return true;
    } catch (err) {
      if (!(err instanceof AccountGateError)) throw err;
      this.refuse(ws, err.code);
      return false;
    }
  }

  /** Re-check the account while the socket stays open (see {@link AccountWatch}). */
  private watchAccount(ws: WebSocket, userId: string, id: TokenIdentity): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    const unwatch = this.watch.watch(userId, id, (code) => this.refuse(ws, code));
    ws.once('close', unwatch);
  }

  /** Close a socket whose account is not approved: an error frame, then 4403 with the code. */
  private refuse(ws: WebSocket, code: AccountGateCode): void {
    this.deps.logger.warn({ event: 'stream.auth_rejected', reason: code }, 'auth rejected');
    sendFrame(ws, { type: 'error', code });
    ws.close(CLOSE_FORBIDDEN, code);
  }

  /** Runs one auth stage; on failure closes the socket (4401 for a rejected token, else 1011). */
  private async step<T>(
    ws: WebSocket,
    stage: AuthStage,
    run: () => Promise<T>,
  ): Promise<T | undefined> {
    try {
      return await run();
    } catch (err) {
      if (err instanceof AuthError && err.reason !== 'discovery') this.rejectToken(ws, err);
      else this.fail(ws, stage, err);
      return undefined;
    }
  }

  private reject(ws: WebSocket, reason: string, closeReason: string, extra?: object): void {
    this.deps.logger.warn({ event: 'stream.auth_rejected', reason, ...extra }, 'auth rejected');
    ws.close(CLOSE_UNAUTHORIZED, closeReason);
  }

  private rejectToken(ws: WebSocket, err: AuthError): void {
    const exp = (err as { exp?: unknown }).exp;
    const skew =
      typeof exp === 'number' ? { expSkewSec: Math.round(Date.now() / MS_PER_SECOND - exp) } : {};
    this.reject(ws, err.reason, err.reason, skew);
  }

  private fail(ws: WebSocket, stage: AuthStage, err: unknown): void {
    const code = err instanceof ConnectError ? err.code : undefined;
    const msg = err instanceof Error ? err.message : String(err);
    this.deps.logger.error(
      { event: 'stream.auth_failed', stage, err: msg, ...(code === undefined ? {} : { code }) },
      'auth failed',
    );
    ws.close(CLOSE_INTERNAL, 'internal error');
  }

  /**
   * Register the socket for live events first, then replay what it missed after `after`: live
   * items arriving meanwhile are buffered and flushed afterwards, skipping ids already replayed.
   */
  private async register(ws: WebSocket, userId: string, after: string | undefined): Promise<void> {
    if (ws.readyState !== WebSocket.OPEN) return;
    const set = this.sockets.get(userId) ?? new Set<WebSocket>();
    set.add(ws);
    this.sockets.set(userId, set);
    this.alive.add(ws);
    ws.on('pong', () => this.alive.add(ws));
    ws.once('close', () => {
      set.delete(ws);
      this.replayed.delete(ws);
      if (set.size === 0 && this.sockets.get(userId) === set) this.sockets.delete(userId);
    });
    if (after === undefined) {
      sendFrame(ws, { type: 'ready', replayed: 0 });
      return;
    }
    this.buffers.set(ws, []);
    await this.replay(ws, userId, after);
  }

  private async replay(ws: WebSocket, userId: string, after: string): Promise<void> {
    const sent = new Set<string>();
    this.replayed.set(ws, sent);
    let resync = !replayable(after);
    if (!resync) {
      try {
        const missed = await listEventsAfter(this.deps.pool, userId, after, STREAM_REPLAY_MAX);
        resync = missed.truncated;
        if (!this.sendAll(ws, missed.items, sent)) return;
      } catch (err) {
        const msg = (err as Error).message;
        this.deps.logger.error({ event: 'stream.replay_failed', err: msg }, 'replay failed');
        resync = true;
      }
    }
    // No await below: nothing can be buffered between taking the buffer and going live.
    const buffered = this.buffers.get(ws) ?? [];
    this.buffers.delete(ws);
    sendFrame(ws, { type: 'ready', replayed: sent.size });
    if (resync || this.outaged.has(ws)) sendFrame(ws, { type: 'resync' });
    for (const event of buffered) {
      if (!sent.has(event.id)) sendFrame(ws, { type: 'event', event });
    }
  }

  /** Sends each item as an event frame, recording its id; false when the socket stopped taking frames. */
  private sendAll(ws: WebSocket, items: ThreadItem[], sent: Set<string>): boolean {
    for (const event of items) {
      if (!sendFrame(ws, { type: 'event', event })) return false;
      sent.add(event.id);
    }
    return true;
  }

  private broadcastResync(): void {
    for (const set of this.sockets.values()) {
      for (const ws of set) {
        if (this.buffers.has(ws)) this.outaged.add(ws);
        else sendFrame(ws, { type: 'resync' });
      }
    }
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
    client.on('notification', (m) => void this.onNotification(m.channel, m.payload));
    this.listen(client).catch(() => this.reconnect(client));
  }

  private async listen(client: pg.Client): Promise<void> {
    await client.connect();
    // Readiness probes read pg_stat_activity.query: the last LISTEN must be event_log.
    for (const channel of [ALIVE_CHANNEL, CHANNEL]) {
      if (!this.closed) await client.query(`LISTEN ${channel}`);
    }
    if (this.closed) {
      client.removeAllListeners();
      client.on('error', noop);
      await client.end().catch(noop);
      return;
    }
    this.attempt = 0;
    this.listener = client;
    if (this.outage) {
      this.outage = false;
      this.broadcastResync();
    }
  }

  private defaultFactory(): (() => pg.Client) | undefined {
    const url = this.deps.databaseUrl;
    return url === undefined ? undefined : () => new pg.Client({ connectionString: url });
  }

  private reconnect(client: pg.Client): void {
    if (this.listener === client) this.listener = undefined;
    if (!this.closed) this.outage = true;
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

  private async onNotification(channel: string, payload: string | undefined): Promise<void> {
    if (channel === CHANNEL) await this.onNotify(payload);
    else if (channel === ALIVE_CHANNEL) this.onAlive(payload);
  }

  private onAlive(payload: string | undefined): void {
    const notice = parseAlive(payload);
    if (notice) void this.relay.forward(this.deps, notice, this.sockets.get(notice.userId));
  }

  private async onNotify(raw: string | undefined): Promise<void> {
    const notice = parseNotice(raw);
    const set = notice && this.sockets.get(notice.user_id);
    if (!notice || !set || set.size === 0) return;
    try {
      const event = await fetchEvent(this.deps.pool, notice.user_id, notice.id);
      if (event === undefined) return;
      for (const ws of set) {
        if (this.replayed.get(ws)?.has(event.id)) continue;
        const held = this.buffers.get(ws);
        if (held) held.push(event);
        else sendFrame(ws, { type: 'event', event });
      }
    } catch (err) {
      const msg = (err as Error).message;
      this.deps.logger.error({ event: 'stream.fetch_failed', err: msg }, 'fetch failed');
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.pinger);
    this.watch.stop();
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
 * task_alive, forwards each new event and each alive notice only to its owner's sockets.
 * @param deps - verifier, user directory, pool, logger and optional listener factory.
 */
export function createStream(deps: StreamDeps): Stream {
  const hub = new StreamHub(deps);
  return { onUpgrade: hub.onUpgrade, close: () => hub.close() };
}
