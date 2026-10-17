import { STATUS_CODES, type IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import {
  COMPUTER_MAX_VIEWERS,
  COMPUTER_STREAM_BEARER_PROTOCOL,
  ComputerStreamClose,
} from '@magnet/api-contract';
import { ControlLock, VmKind, VmState } from '@magnet/guard-proto';
import type { Agents, Computer, UserDirectory } from '@magnet/guard-proto';
import { AuthError } from '@magnet/service-kit';
import type { createLogger } from '@magnet/service-kit';
import type pg from 'pg';
import { WebSocket, WebSocketServer } from 'ws';
import type { RawData } from 'ws';
import { checkOwnership, getDesktopStatus, verifyTicket, vmKindFor } from './computer.js';
import type { TicketClaims } from './computer.js';
import { AsyncQueue } from './async-queue.js';
import { RfbInputFilter } from './rfb-filter.js';
import type { Verifier } from './routes.js';
import type { Stream } from './stream.js';
import { UPSTREAM_RETRY_AFTER_SECONDS, upstreamStatus } from './upstream-errors.js';

/** Path that accepts the desktop stream WebSocket upgrade. */
export const COMPUTER_STREAM_PATH = '/v1/computer/stream';
/** Interval at which a viewer's desktop, agent and input lock are re-checked. */
export const COMPUTER_POLL_INTERVAL_MS = 3000;

/** Dependencies of {@link createComputerStream}. */
export interface ComputerStreamDeps {
  verifier: Verifier;
  userDirectory: Client<typeof UserDirectory>;
  agents: Client<typeof Agents>;
  /** Computer Runtime client; absent when COMPUTER_URL is unset (upgrades answer 503). */
  computer?: Client<typeof Computer> | undefined;
  /** HMAC key of view tickets; absent when COMPUTER_TICKET_SECRET is unset (upgrades answer 503). */
  ticketSecret?: string | undefined;
  /** Pool holding `computer.agent_settings`; absent means every agent uses the shared VM. */
  pool?: pg.Pool | undefined;
  logger: ReturnType<typeof createLogger>;
  /** Clock in epoch milliseconds (tests). */
  now?: (() => number) | undefined;
  /** Override of {@link COMPUTER_POLL_INTERVAL_MS} (tests). */
  pollIntervalMs?: number | undefined;
  /** Override of the per-desktop viewer cap (tests). */
  maxViewers?: number | undefined;
}

const BASE = 'http://localhost';
const MAX_FRAME_BYTES = 1_048_576;
const MS_PER_SECOND = 1000;
const MAX_TIMER_MS = 2_147_483_647;
const CLOSE_GOING_AWAY = 1001;
const CLOSE_UNSUPPORTED = 1003;
const CLOSE_PROTOCOL = 1002;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_CONFLICT = 409;
const HTTP_INTERNAL = 500;
const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;
const BEARER_PREFIX = COMPUTER_STREAM_BEARER_PROTOCOL;
const noop = (): void => undefined;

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

/** A viewer that passed every check. */
interface Admitted {
  claims: TicketClaims;
  lock: ControlLock;
  /** The VM kind that hosts the desktop, fixed at admission (a settings change applies on the next wake). */
  kind: VmKind;
  /** Epoch seconds at which the viewer's access token expires. */
  tokenExpiresAt: number | undefined;
}

type Upstream = { userId?: string; agentId?: string; kind?: VmKind; data?: Uint8Array };

function reject(socket: Duplex, status: number, code: string): void {
  const body = JSON.stringify({ code, message: code.replace(/_/g, ' ') });
  const head = [
    `HTTP/1.1 ${String(status)} ${STATUS_CODES[status] ?? 'Error'}`,
    'Content-Type: application/json',
    `Content-Length: ${String(Buffer.byteLength(body))}`,
    'Connection: close',
  ];
  if (status === HTTP_UNAVAILABLE)
    head.push(`Retry-After: ${String(UPSTREAM_RETRY_AFTER_SECONDS)}`);
  socket.end(`${head.join('\r\n')}\r\n\r\n${body}`);
}

/** The Authorization header, else the bearer carried as a `bearer.<token>` subprotocol. */
function authorizationOf(req: IncomingMessage): string | undefined {
  if (req.headers.authorization) return req.headers.authorization;
  const offered = String(req.headers['sec-websocket-protocol'] ?? '').split(',');
  const bearer = offered.map((p) => p.trim()).find((p) => p.startsWith(BEARER_PREFIX));
  return bearer === undefined ? undefined : `Bearer ${bearer.slice(BEARER_PREFIX.length)}`;
}

/** Select `binary` (what noVNC offers); otherwise echo the bearer protocol the browser offered. */
function pickProtocol(protocols: Set<string>): string | false {
  if (protocols.has('binary')) return 'binary';
  return [...protocols].find((p) => p.startsWith(BEARER_PREFIX)) ?? false;
}

function toBuffer(data: RawData): Buffer {
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.isBuffer(data) ? data : Buffer.from(data);
}

function closeCodeOf(err: unknown): number {
  const code = err instanceof ConnectError ? err.code : undefined;
  if (code === Code.NotFound) return ComputerStreamClose.agentGone;
  if (code === Code.FailedPrecondition) return ComputerStreamClose.vmSleeping;
  return ComputerStreamClose.upstreamFailed;
}

/** What a session needs from the hub. */
interface SessionCtx {
  computer: Client<typeof Computer>;
  agents: Client<typeof Agents>;
  now: () => number;
  pollMs: number;
}

/** One viewer: relays frames from the desktop and filtered input back, and watches its health. */
class Session {
  private readonly queue = new AsyncQueue<Upstream>();
  private readonly abort = new AbortController();
  private readonly filter = new RfbInputFilter();
  private readonly timers: NodeJS.Timeout[] = [];
  private lock: ControlLock;
  private polling = false;
  private ended = false;

  constructor(
    private readonly ws: WebSocket,
    private readonly ctx: SessionCtx,
    private readonly adm: Admitted,
    private readonly onEnd: () => void,
  ) {
    this.lock = adm.lock;
  }

  start(): void {
    const { u: userId, a: agentId } = this.adm.claims;
    this.ws.on('error', noop);
    this.ws.on('message', (data, binary) => this.fromViewer(data, binary));
    this.ws.once('close', () => this.end());
    this.queue.push({ userId, agentId, kind: this.adm.kind });
    void this.pump();
    this.timers.push(setInterval(() => void this.poll(), this.ctx.pollMs));
    this.armExpiry();
  }

  close(code: number, reason: string): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.close(code, reason);
    this.end();
  }

  private end(): void {
    if (this.ended) return;
    this.ended = true;
    for (const t of this.timers) clearTimeout(t);
    this.queue.close();
    this.abort.abort();
    this.onEnd();
  }

  private armExpiry(): void {
    const exp = this.adm.tokenExpiresAt;
    if (exp === undefined) return;
    const ms = Math.max(0, exp * MS_PER_SECOND - this.ctx.now());
    const end = (): void => this.close(ComputerStreamClose.sessionEnded, 'session ended');
    if (ms <= MAX_TIMER_MS) this.timers.push(setTimeout(end, ms));
  }

  private fromViewer(data: RawData, binary: boolean): void {
    if (!binary) return this.close(CLOSE_UNSUPPORTED, 'binary frames only');
    let out: Buffer;
    try {
      out = this.filter.push(
        toBuffer(data),
        this.lock === ControlLock.USER || this.lock === ControlLock.HANDOFF_PENDING,
      );
    } catch {
      return this.close(CLOSE_PROTOCOL, 'protocol error');
    }
    if (out.length > 0) this.queue.push({ data: out });
  }

  private async pump(): Promise<void> {
    try {
      const frames = this.ctx.computer.openStream(this.queue, { signal: this.abort.signal });
      for await (const frame of frames) {
        if (this.ws.readyState === WebSocket.OPEN) this.ws.send(frame.data);
      }
      this.close(ComputerStreamClose.vmSleeping, 'desktop stopped');
    } catch (err) {
      if (!this.ended) this.close(closeCodeOf(err), 'desktop stream failed');
    }
  }

  private async poll(): Promise<void> {
    if (this.polling || this.ended) return;
    this.polling = true;
    try {
      const code = await this.verdict();
      if (code !== undefined) this.close(code, 'desktop unavailable');
    } finally {
      this.polling = false;
    }
  }

  /** A close code when the agent is gone or the VM no longer runs this desktop; refreshes the lock. */
  private async verdict(): Promise<number | undefined> {
    const { u: userId, a: agentId, vm } = this.adm.claims;
    if ((await checkOwnership(this.ctx.agents, userId, agentId)) === 'not_found') {
      return ComputerStreamClose.agentGone;
    }
    try {
      const st = await getDesktopStatus(this.ctx.computer, userId, agentId, this.adm.kind);
      if (st.vmId !== vm || st.state !== VmState.RUNNING) return ComputerStreamClose.vmSleeping;
      this.lock = st.lock;
    } catch (err) {
      if (err instanceof ConnectError && err.code === Code.NotFound) {
        return ComputerStreamClose.vmSleeping;
      }
    }
    return undefined;
  }
}

class ComputerStreamHub implements Stream {
  private readonly wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_FRAME_BYTES,
    handleProtocols: pickProtocol,
  });
  private readonly usedNonces = new Map<string, number>();
  private readonly viewers = new Map<string, Set<Session>>();

  constructor(private readonly deps: ComputerStreamDeps) {}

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
  private async admit(req: IncomingMessage): Promise<Admitted> {
    const { computer, ticketSecret: secret } = this.deps;
    if (computer === undefined || secret === undefined) {
      throw new Rejection(HTTP_UNAVAILABLE, 'computer_unavailable');
    }
    const who = await this.authenticate(req);
    const claims = this.checkTicket(new URL(req.url ?? '/', BASE), secret, who.userId);
    const { lock, kind } = await this.checkDesktop(computer, claims);
    this.consume(claims);
    return { claims, lock, kind, tokenExpiresAt: who.expiresAt };
  }

  private async authenticate(req: IncomingMessage) {
    try {
      const id = await this.deps.verifier.verify(authorizationOf(req));
      const { issuer, subject, preferredUsername } = id;
      const user = await this.deps.userDirectory.ensureUser({ issuer, subject, preferredUsername });
      return { userId: user.userId, expiresAt: id.expiresAt };
    } catch (err) {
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
  ): Promise<{ lock: ControlLock; kind: VmKind }> {
    const owned = await checkOwnership(this.deps.agents, claims.u, claims.a);
    if (owned === 'not_found') throw new Rejection(HTTP_FORBIDDEN, 'forbidden');
    if (typeof owned === 'object') throw upstream(owned.unavailable, 'registry_unavailable');
    const kind = await vmKindFor(this.deps.pool, claims.u, claims.a).catch(() => {
      throw new Rejection(HTTP_BAD_GATEWAY, 'settings_unavailable');
    });
    const st = await getDesktopStatus(computer, claims.u, claims.a, kind).catch((err: unknown) => {
      const missing = err instanceof ConnectError && err.code === Code.NotFound;
      throw missing
        ? new Rejection(HTTP_CONFLICT, 'computer_not_running')
        : upstream(err, 'computer_not_running');
    });
    if (st.vmId !== claims.vm) throw new Rejection(HTTP_FORBIDDEN, 'forbidden');
    if (st.state !== VmState.RUNNING) throw new Rejection(HTTP_CONFLICT, 'computer_not_running');
    return { lock: st.lock, kind };
  }

  /** Mark the ticket used; a second use is refused. Entries drop once the ticket would expire. */
  private consume(claims: TicketClaims): void {
    const nowSeconds = Math.floor(this.now() / MS_PER_SECOND);
    for (const [nonce, exp] of this.usedNonces)
      if (exp <= nowSeconds) this.usedNonces.delete(nonce);
    if (this.usedNonces.has(claims.n)) throw new Rejection(HTTP_UNAUTHORIZED, 'ticket_used');
    this.usedNonces.set(claims.n, claims.exp);
  }

  private accept(ws: WebSocket, adm: Admitted): void {
    const agentId = adm.claims.a;
    const set = this.viewers.get(agentId) ?? new Set<Session>();
    if (set.size >= (this.deps.maxViewers ?? COMPUTER_MAX_VIEWERS)) {
      ws.on('error', noop);
      ws.close(ComputerStreamClose.viewerLimit, 'viewer limit reached');
      return;
    }
    const { computer } = this.deps;
    if (computer === undefined) return void ws.close(ComputerStreamClose.upstreamFailed);
    const ctx = {
      computer,
      agents: this.deps.agents,
      now: () => this.now(),
      pollMs: this.deps.pollIntervalMs ?? COMPUTER_POLL_INTERVAL_MS,
    };
    const session = new Session(ws, ctx, adm, () => this.release(agentId, session));
    set.add(session);
    this.viewers.set(agentId, set);
    session.start();
  }

  private release(agentId: string, session: Session): void {
    const set = this.viewers.get(agentId);
    set?.delete(session);
    if (set?.size === 0) this.viewers.delete(agentId);
  }

  async close(): Promise<void> {
    for (const set of [...this.viewers.values()]) {
      for (const s of [...set]) s.close(CLOSE_GOING_AWAY, 'server shutting down');
    }
    for (const ws of this.wss.clients) ws.terminate();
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
