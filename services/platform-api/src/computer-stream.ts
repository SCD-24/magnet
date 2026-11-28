import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { COMPUTER_MAX_VIEWERS, ComputerStreamClose } from '@magnet/api-contract';
import type { ControlLock } from '@magnet/guard-proto';
import { VmState } from '@magnet/guard-proto';
import type { Agents, Computer, PolicyGuard, UserDirectory } from '@magnet/guard-proto';
import { AuthError } from '@magnet/service-kit';
import type { createLogger } from '@magnet/service-kit';
import type pg from 'pg';
import { WebSocket, WebSocketServer } from 'ws';
import { ulid } from 'ulid';
import { AccountGateError, assertAccountApproved } from './account-gate.js';
import { AccountWatch } from './account-watch.js';
import { checkOwnership, getDesktopStatus, verifyTicket } from './computer.js';
import type { TicketClaims } from './computer.js';
import { createPgControlFeed } from './computer-control-feed.js';
import type { ControlFeed } from './computer-control-feed.js';
import { authorizationOf, pickProtocol, reject } from './computer-stream-upgrade.js';
import { Session } from './computer-stream-session.js';
import type { Admitted, SessionCtx } from './computer-stream-session.js';
import { VIEW_HEARTBEAT_MS, createPgLiveViewStore } from './computer-view-store.js';
import type { LiveViewStore } from './computer-view-store.js';
import type { Verifier } from './routes.js';
import type { Stream } from './stream.js';
import { ensureUserRequest } from './stream-auth.js';
import type { TokenIdentity } from './stream-auth.js';
import { upstreamStatus } from './upstream-errors.js';

/** Path that accepts the desktop stream WebSocket upgrade. */
export const COMPUTER_STREAM_PATH = '/v1/computer/stream';
/**
 * Interval at which a viewer's desktop, agent and input lock are re-checked when lock changes are
 * not pushed (no database URL for the control feed).
 */
export const COMPUTER_POLL_INTERVAL_MS = 3000;
/** Safety re-check interval while lock changes are pushed to the stream by the control feed. */
export const COMPUTER_SAFETY_POLL_INTERVAL_MS = 15_000;

/** Dependencies of {@link createComputerStream}. */
export interface ComputerStreamDeps {
  verifier: Verifier;
  userDirectory: Client<typeof UserDirectory>;
  agents: Client<typeof Agents>;
  /** Computer Runtime client; absent when COMPUTER_URL is unset (upgrades answer 503). */
  computer?: Client<typeof Computer> | undefined;
  /**
   * Policy Guard client that mints the control tokens the holder's stream relays to the VM daemon;
   * without it no token is sent, so the daemon drops viewer input (fail closed).
   */
  guard?: Client<typeof PolicyGuard> | undefined;
  /** HMAC key of view tickets; absent when COMPUTER_TICKET_SECRET is unset (upgrades answer 503). */
  ticketSecret?: string | undefined;
  /**
   * Pool holding the shared live-view state: redeemed tickets and open viewers (issue #195).
   */
  pool?: pg.Pool | undefined;
  /**
   * Live-view state shared by every replica; defaults to Postgres over `pool`. Without either,
   * upgrades answer 503.
   */
  store?: LiveViewStore | undefined;
  /** Override of {@link VIEW_HEARTBEAT_MS}, how often a viewer refreshes its session (tests). */
  heartbeatMs?: number | undefined;
  logger: ReturnType<typeof createLogger>;
  /** Clock in epoch milliseconds (tests). */
  now?: (() => number) | undefined;
  /**
   * Source of pushed input-lock and input-holder changes; defaults to the Postgres LISTEN/NOTIFY
   * feed over `pool` when `databaseUrl` or `listenClientFactory` is given. Without any, the
   * periodic re-check at {@link COMPUTER_POLL_INTERVAL_MS} is the only gate.
   */
  controlFeed?: ControlFeed | undefined;
  /** Connection string of the dedicated LISTEN client behind the default control feed. */
  databaseUrl?: string | undefined;
  /** Builds the dedicated LISTEN client of the default control feed (tests). */
  listenClientFactory?: (() => pg.Client) | undefined;
  /** Override of the periodic re-check interval (tests). */
  pollIntervalMs?: number | undefined;
  /** Override of the per-desktop viewer cap (tests). */
  maxViewers?: number | undefined;
}

const BASE = 'http://localhost';
const MAX_FRAME_BYTES = 1_048_576;
const MS_PER_SECOND = 1000;
const CLOSE_GOING_AWAY = 1001;
/** Close code of an open viewer whose account is no longer approved; the reason is the code. */
const CLOSE_FORBIDDEN = 4403;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_CONFLICT = 409;
const HTTP_INTERNAL = 500;
const HTTP_UNAVAILABLE = 503;
const noop = (): void => undefined;

/** An admitted viewer plus the identity its account is re-checked with. */
type Viewer = Admitted & { identity: TokenIdentity };

/** A request refused before the upgrade, with the HTTP status and code to answer. */
class Rejection extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

/** An upstream failure: 503 (with Retry-After) when it is unavailable, else 502. */
const upstream = (err: unknown, code: string): Rejection =>
  new Rejection(upstreamStatus(err), code);

class ComputerStreamHub implements Stream {
  private readonly wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_FRAME_BYTES,
    handleProtocols: pickProtocol,
  });
  /** Viewers connected to THIS instance, kept only to close them on shutdown. */
  private readonly local = new Set<Session>();
  /** Registrations and removals in flight, awaited on shutdown. */
  private readonly pending = new Set<Promise<unknown>>();
  private readonly store: LiveViewStore | undefined;
  private readonly feed: ControlFeed | undefined;
  /** Closes the viewers of accounts that stopped being approved. */
  private readonly watch: AccountWatch;
  private closing = false;

  constructor(private readonly deps: ComputerStreamDeps) {
    this.store =
      deps.store ?? (deps.pool === undefined ? undefined : createPgLiveViewStore(deps.pool));
    this.feed =
      deps.controlFeed ??
      (deps.pool === undefined
        ? undefined
        : createPgControlFeed({
            pool: deps.pool,
            logger: deps.logger,
            databaseUrl: deps.databaseUrl,
            listenClientFactory: deps.listenClientFactory,
          }));
    this.watch = new AccountWatch(deps, 'computer_stream.recheck_failed');
  }

  onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    if (new URL(req.url ?? '/', BASE).pathname !== COMPUTER_STREAM_PATH) {
      socket.destroy();
      return;
    }
    socket.on('error', noop);
    void this.upgrade(req, socket, head);
  };

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    try {
      const adm = await this.admit(req);
      this.wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws, adm));
    } catch (err) {
      if (err instanceof Rejection) return reject(socket, err.status, err.code);
      this.deps.logger.error(
        { event: 'computer_stream.failed', err: String(err) },
        'upgrade failed',
      );
      reject(socket, HTTP_INTERNAL, 'internal_error');
    }
  }

  /** Every check a viewer must pass before the upgrade; consumes the ticket last. */
  private async admit(req: IncomingMessage): Promise<Viewer> {
    const { computer, ticketSecret: secret } = this.deps;
    if (computer === undefined || secret === undefined || this.store === undefined) {
      throw new Rejection(HTTP_UNAVAILABLE, 'computer_unavailable');
    }
    const who = await this.authenticate(req);
    const claims = this.checkTicket(new URL(req.url ?? '/', BASE), secret, who.userId);
    const lock = await this.checkDesktop(computer, claims);
    await this.consume(this.store, claims);
    const { expiresAt: tokenExpiresAt, bearer, identity } = who;
    return { claims, lock, tokenExpiresAt, bearer, identity };
  }

  private async authenticate(req: IncomingMessage) {
    try {
      const authorization = authorizationOf(req);
      const id = await this.deps.verifier.verify(authorization);
      const user = await ensureUserRequest(this.deps.userDirectory, id);
      assertAccountApproved(user.status);
      const bearer = (authorization ?? '').replace(/^Bearer\s+/i, '');
      return { userId: user.userId, expiresAt: id.expiresAt, bearer, identity: id };
    } catch (err) {
      if (err instanceof AccountGateError) throw new Rejection(HTTP_FORBIDDEN, err.code);
      if (err instanceof AuthError && err.reason === 'discovery') {
        throw new Rejection(HTTP_UNAVAILABLE, 'auth_unavailable');
      }
      if (err instanceof AuthError) throw new Rejection(HTTP_UNAUTHORIZED, 'unauthorized');
      throw upstream(err, 'registry_unavailable');
    }
  }

  private checkTicket(url: URL, secret: string, userId: string): TicketClaims {
    const ticket = url.searchParams.get('ticket');
    if (!ticket) throw new Rejection(HTTP_UNAUTHORIZED, 'invalid_ticket');
    const claims = verifyTicket(secret, ticket, Math.floor(this.now() / MS_PER_SECOND));
    if (claims === 'invalid') throw new Rejection(HTTP_UNAUTHORIZED, 'invalid_ticket');
    if (claims === 'expired') throw new Rejection(HTTP_UNAUTHORIZED, 'ticket_expired');
    const agent = url.searchParams.get('agent');
    if (claims.u !== userId || (agent !== null && agent !== claims.a)) {
      throw new Rejection(HTTP_FORBIDDEN, 'forbidden');
    }
    return claims;
  }

  private async checkDesktop(
    computer: Client<typeof Computer>,
    claims: TicketClaims,
  ): Promise<ControlLock> {
    const owned = await checkOwnership(this.deps.agents, claims.u, claims.a);
    if (owned === 'not_found') throw new Rejection(HTTP_FORBIDDEN, 'forbidden');
    if (typeof owned === 'object') throw upstream(owned.unavailable, 'registry_unavailable');
    const st = await getDesktopStatus(computer, claims.u, claims.a).catch((err: unknown) => {
      const missing = err instanceof ConnectError && err.code === Code.NotFound;
      throw missing
        ? new Rejection(HTTP_CONFLICT, 'computer_not_running')
        : upstream(err, 'computer_not_running');
    });
    if (st.vmId !== claims.vm) throw new Rejection(HTTP_FORBIDDEN, 'forbidden');
    if (st.state !== VmState.RUNNING) throw new Rejection(HTTP_CONFLICT, 'computer_not_running');
    return st.lock;
  }

  /**
   * Redeem the ticket in the shared store: exactly one redemption wins across all replicas, any
   * other (or an expired one) is refused as used. Fails closed when the store is unreachable.
   */
  private async consume(store: LiveViewStore, claims: TicketClaims): Promise<void> {
    const nowSeconds = Math.floor(this.now() / MS_PER_SECOND);
    const redeemed = await store
      .redeemTicket(claims.u, claims.n, claims.exp, nowSeconds)
      .catch((err: unknown) => {
        this.deps.logger.error(
          { event: 'computer_stream.redeem_failed', err: String(err) },
          'ticket redemption failed',
        );
        throw new Rejection(HTTP_UNAVAILABLE, 'ticket_store_unavailable');
      });
    if (!redeemed) throw new Rejection(HTTP_UNAUTHORIZED, 'ticket_used');
  }

  private accept(ws: WebSocket, adm: Viewer): void {
    ws.on('error', noop);
    this.track(this.register(ws, adm));
  }

  /**
   * Register the viewer in the shared store unless the desktop already has the maximum number of
   * live viewers across all replicas, then start relaying.
   */
  private async register(ws: WebSocket, adm: Viewer): Promise<void> {
    const { u: userId, a: agentId } = adm.claims;
    const id = adm.claims.s ?? ulid();
    const verdict = await this.reserve(userId, agentId, id);
    if (verdict === 'full') return void ws.close(ComputerStreamClose.viewerLimit, 'viewer limit');
    if (verdict === 'failed') {
      return void ws.close(ComputerStreamClose.upstreamFailed, 'viewer registry unavailable');
    }
    if (this.closing || ws.readyState !== WebSocket.OPEN) {
      ws.terminate();
      return this.forget(userId, id);
    }
    this.relay(ws, adm, id);
  }

  private async reserve(
    userId: string,
    agentId: string,
    id: string,
  ): Promise<'ok' | 'full' | 'failed'> {
    try {
      const max = this.deps.maxViewers ?? COMPUTER_MAX_VIEWERS;
      return (await this.store?.openSession(userId, agentId, id, max)) ? 'ok' : 'full';
    } catch (err) {
      this.deps.logger.error(
        { event: 'computer_stream.open_failed', err: String(err) },
        'viewer registration failed',
      );
      return 'failed';
    }
  }

  private sessionCtx(): SessionCtx | undefined {
    const { computer } = this.deps;
    const { store } = this;
    if (computer === undefined || store === undefined) return undefined;
    return {
      computer,
      agents: this.deps.agents,
      store,
      logger: this.deps.logger,
      now: () => this.now(),
      pollMs:
        this.deps.pollIntervalMs ??
        (this.feed === undefined ? COMPUTER_POLL_INTERVAL_MS : COMPUTER_SAFETY_POLL_INTERVAL_MS),
      feed: this.feed,
      guard: this.deps.guard,
      heartbeatMs: this.deps.heartbeatMs ?? VIEW_HEARTBEAT_MS,
      maxViewers: this.deps.maxViewers ?? COMPUTER_MAX_VIEWERS,
    };
  }

  /** Start relaying; the viewer's account is re-checked while it stays open. */
  private relay(ws: WebSocket, adm: Viewer, id: string): void {
    const ctx = this.sessionCtx();
    if (ctx === undefined) {
      ws.close(ComputerStreamClose.upstreamFailed);
      return this.forget(adm.claims.u, id);
    }
    const session = new Session(ws, ctx, adm, id, () => {
      unwatch();
      this.local.delete(session);
      this.forget(adm.claims.u, id);
    });
    const unwatch = this.watch.watch(adm.claims.u, adm.identity, (code) =>
      session.close(CLOSE_FORBIDDEN, code),
    );
    this.local.add(session);
    session.start();
  }

  /** Delete a viewer's shared row; on failure the row lapses once its heartbeat stops. */
  private forget(userId: string, sessionId: string): void {
    const { store } = this;
    if (store === undefined) return;
    this.track(
      store.closeSession(userId, sessionId).catch((err: unknown) => {
        this.deps.logger.warn(
          { event: 'computer_stream.close_failed', err: String(err) },
          'viewer removal failed',
        );
      }),
    );
  }

  private track(work: Promise<unknown>): void {
    const done = work.then(noop, noop);
    this.pending.add(done);
    void done.then(() => this.pending.delete(done));
  }

  async close(): Promise<void> {
    this.closing = true;
    this.watch.stop();
    for (const s of [...this.local]) s.close(CLOSE_GOING_AWAY, 'server shutting down');
    for (const ws of this.wss.clients) ws.terminate();
    await Promise.allSettled([...this.pending]);
    await this.feed?.close();
    await new Promise<void>((done) => this.wss.close(() => done()));
  }
}

/**
 * Create the `GET /v1/computer/stream` WebSocket gateway. A viewer presents its own bearer
 * (Authorization header or `bearer.<token>` subprotocol) plus a single-use view ticket; the
 * gateway then relays the agent's RFB stream through Computer.OpenStream and drops the viewer's
 * input messages unless the user holds the input lock.
 * @param deps - verifier, registry and Computer Runtime clients, ticket secret and logger.
 */
export function createComputerStream(deps: ComputerStreamDeps): Stream {
  const hub = new ComputerStreamHub(deps);
  return { onUpgrade: hub.onUpgrade, close: () => hub.close() };
}
