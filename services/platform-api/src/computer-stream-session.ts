import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { ComputerStreamClose } from '@magnet/api-contract';
import { ControlLock, VmState } from '@magnet/guard-proto';
import type { Agents, Computer, PolicyGuard } from '@magnet/guard-proto';
import type { createLogger } from '@magnet/service-kit';
import { WebSocket } from 'ws';
import type { RawData } from 'ws';
import { checkOwnership, getDesktopStatus } from './computer.js';
import type { DesktopStatus, TicketClaims } from './computer.js';
import { AsyncQueue } from './async-queue.js';
import type { ControlFeed, ControlSignal } from './computer-control-feed.js';
import type { LiveViewStore } from './computer-view-store.js';
import { COMPUTER_RPC_TIMEOUT_MS } from './computer-wake.js';
import { RfbInputFilter } from './rfb-filter.js';

const MS_PER_SECOND = 1000;
const MAX_TIMER_MS = 2_147_483_647;
const CLOSE_UNSUPPORTED = 1003;
const CLOSE_PROTOCOL = 1002;
const noop = (): void => undefined;
/** How often the input holder renews its take-over grant and fetches a fresh control token. */
export const CONTROL_RENEW_MS = 20_000;

/** A viewer that passed every check. */
export interface Admitted {
  claims: TicketClaims;
  lock: ControlLock;
  /** Epoch seconds at which the viewer's access token expires. */
  tokenExpiresAt: number | undefined;
  /** The viewer's raw access token, relayed to Policy Guard for control tokens. Never log it. */
  bearer: string;
}

type Upstream = { userId?: string; agentId?: string; data?: Uint8Array; controlToken?: string };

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

/** A desktop status read: the status, or what the read threw. */
type StatusRead = { st: DesktopStatus } | { err: unknown };

/** The close code for a failed status read: sleeping when the runtime has no such VM, else none. */
function closeOnStatusError(err: unknown): number | undefined {
  if (err instanceof ConnectError && err.code === Code.NotFound) {
    return ComputerStreamClose.vmSleeping;
  }
  return undefined;
}

/** What a session needs from the hub. */
export interface SessionCtx {
  computer: Client<typeof Computer>;
  agents: Client<typeof Agents>;
  /** The shared live-view state, for the heartbeat. */
  store: LiveViewStore;
  logger: ReturnType<typeof createLogger>;
  now: () => number;
  pollMs: number;
  heartbeatMs: number;
  maxViewers: number;
  /** Pushes lock and input-holder changes; without it only the periodic re-check sees them. */
  feed?: ControlFeed | undefined;
  /** Mints the control tokens the VM daemon needs for viewer input; without it none is sent. */
  guard?: Client<typeof PolicyGuard> | undefined;
}

/** Whether a lock state is a user hold (a hold in its viewer-gone grace still counts). */
function userHolds(lock: ControlLock): boolean {
  return lock === ControlLock.USER || lock === ControlLock.HANDOFF_PENDING;
}

/** One viewer: relays frames from the desktop and filtered input back, and watches its health. */
export class Session {
  private readonly queue = new AsyncQueue<Upstream>();
  private readonly abort = new AbortController();
  private readonly filter = new RfbInputFilter();
  private readonly timers: NodeJS.Timeout[] = [];
  private lock: ControlLock;
  private polling = false;
  /** Whether this viewer is the one that took the input lock. */
  private holder = false;
  /** Bumped by every pushed drop, so a lock read begun earlier cannot undo it. */
  private generation = 0;
  private refreshing = false;
  private stale = false;
  private ended = false;
  private unsubscribe: (() => void) | undefined;
  /** The grant renewal timer, set while this viewer may type and its grant has not lapsed. */
  private renewal: NodeJS.Timeout | undefined;
  private renewing = false;
  /** Whether this session already warned that it may type but cannot mint control tokens. */
  private warnedUnconfigured = false;

  constructor(
    private readonly ws: WebSocket,
    private readonly ctx: SessionCtx,
    private readonly adm: Admitted,
    /** This viewer's id in `computer.view_session`. */
    readonly id: string,
    private readonly onEnd: () => void,
  ) {
    this.lock = adm.lock;
  }

  start(): void {
    const { u: userId, a: agentId } = this.adm.claims;
    this.ws.on('error', noop);
    this.ws.on('message', (data, binary) => this.fromViewer(data, binary));
    this.ws.once('close', () => this.end());
    this.queue.push({ userId, agentId });
    void this.pump();
    this.timers.push(setInterval(() => void this.poll(), this.ctx.pollMs));
    this.timers.push(setInterval(() => void this.beat(), this.ctx.heartbeatMs));
    this.armExpiry();
    this.unsubscribe = this.ctx.feed?.subscribe(userId, agentId, (s) => this.onSignal(s));
    void this.refreshControl(true);
  }

  close(code: number, reason: string): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.close(code, reason);
    this.end();
  }

  private end(): void {
    if (this.ended) return;
    this.ended = true;
    for (const t of this.timers) clearTimeout(t);
    this.stopRenewal();
    this.unsubscribe?.();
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
      out = this.filter.push(toBuffer(data), this.mayType());
    } catch {
      return this.close(CLOSE_PROTOCOL, 'protocol error');
    }
    if (out.length > 0) this.queue.push({ data: out });
  }

  /** Input goes through only while the user holds the lock AND this viewer is the one that took it. */
  private mayType(): boolean {
    return this.holder && userHolds(this.lock);
  }

  /**
   * A pushed change: a lock that left the user is applied before anything is read, so input
   * stops at once; the rest is read back from the runtime and the shared holder record.
   */
  private onSignal(signal: ControlSignal): void {
    if (this.ended) return;
    if (signal.to !== undefined && signal.to !== 'user' && signal.to !== 'handoff_pending') {
      this.generation += 1;
      this.holder = false;
      this.lock = signal.to === 'requested' ? ControlLock.REQUESTED : ControlLock.AGENT;
      this.syncGrant();
    }
    void this.refreshControl(false);
  }

  /** Re-read the lock and the holder; reads that overlap are folded into one more pass. */
  private async refreshControl(adopt: boolean): Promise<void> {
    if (this.refreshing) {
      this.stale = true;
      return;
    }
    this.refreshing = true;
    try {
      do {
        this.stale = false;
        await this.readControl(adopt);
        adopt = false;
      } while (this.stale && !this.ended);
    } finally {
      this.refreshing = false;
    }
  }

  private async readControl(adopt: boolean): Promise<void> {
    const { u: userId, a: agentId } = this.adm.claims;
    const seen = this.generation;
    try {
      const { lock } = await this.ctx.computer.getControl(
        { userId, agentId },
        { timeoutMs: COMPUTER_RPC_TIMEOUT_MS },
      );
      const holder = userHolds(lock) && (await this.readHolder(adopt));
      if (seen !== this.generation) return void (this.stale = true);
      this.lock = lock;
      this.holder = holder;
      this.syncGrant();
    } catch (err) {
      this.ctx.logger.warn(
        { event: 'computer_stream.control_refresh_failed', err: String(err) },
        'control refresh failed',
      );
    }
  }

  /** Whether this viewer holds input; a new viewer takes it when the previous holder is gone. */
  private async readHolder(adopt: boolean): Promise<boolean> {
    const { u: userId, a: agentId } = this.adm.claims;
    const { store } = this.ctx;
    if (adopt && (await store.adoptInput(userId, agentId, this.id))) return true;
    return store.holdsInput(userId, this.id);
  }

  /**
   * Renew the take-over grant while this viewer may type: at once when it becomes the holder, then
   * every {@link CONTROL_RENEW_MS}. Stops when it may no longer type. Without a guard client no
   * token can be minted, so the daemon drops the input; that is warned once per session.
   */
  private syncGrant(): void {
    if (this.ended) return;
    if (!this.mayType()) return this.stopRenewal();
    if (this.ctx.guard === undefined) return this.warnUnconfigured();
    if (this.renewal !== undefined) return;
    this.renewal = setInterval(() => void this.renew(), CONTROL_RENEW_MS);
    void this.renew();
  }

  private warnUnconfigured(): void {
    if (this.warnedUnconfigured) return;
    this.warnedUnconfigured = true;
    this.ctx.logger.warn(
      { event: 'computer_stream.control_token_unconfigured' },
      'viewer may type but no Policy Guard client is configured; input will be dropped',
    );
  }

  private stopRenewal(): void {
    clearInterval(this.renewal);
    this.renewal = undefined;
  }

  /**
   * Extend the grant and, only if it was still live, send a fresh control token upstream. A
   * lapsed grant stops the renewal: only a new take over opens one again. Failures keep the
   * stream open; the next renewal retries.
   */
  private async renew(): Promise<void> {
    if (this.renewing) return;
    this.renewing = true;
    try {
      if (await this.renewGrant()) await this.sendControlToken();
    } finally {
      this.renewing = false;
    }
  }

  private async renewGrant(): Promise<boolean> {
    const { u: userId, a: agentId } = this.adm.claims;
    try {
      if (await this.ctx.store.renewGrant(userId, agentId)) return !this.ended && this.mayType();
      this.stopRenewal();
    } catch (err) {
      this.ctx.logger.warn(
        { event: 'computer_stream.control_grant_failed', err: String(err) },
        'control grant renewal failed',
      );
    }
    return false;
  }

  private async sendControlToken(): Promise<void> {
    const { guard, logger } = this.ctx;
    try {
      const minted = await guard?.issueControlToken(
        { userOidcToken: this.adm.bearer, agentId: this.adm.claims.a },
        { timeoutMs: COMPUTER_RPC_TIMEOUT_MS },
      );
      if (minted !== undefined && !this.ended)
        this.queue.push({ controlToken: minted.controlToken });
    } catch (err) {
      // The code only: neither the bearer nor any token belongs in the log.
      const code = err instanceof ConnectError ? Code[err.code] : 'internal';
      logger.warn({ event: 'computer_stream.control_token_failed', code }, 'control token failed');
    }
  }

  private async pump(): Promise<void> {
    try {
      // No deadline: a live view stream is open-ended and ends by abort or the VM sleeping.
      const frames = this.ctx.computer.openStream(this.queue, { signal: this.abort.signal });
      for await (const frame of frames) {
        if (this.ws.readyState === WebSocket.OPEN) this.ws.send(frame.data);
      }
      this.close(ComputerStreamClose.vmSleeping, 'desktop stopped');
    } catch (err) {
      if (this.ended) return;
      // The code only: neither the bearer nor any token belongs in the log.
      const code = err instanceof ConnectError ? Code[err.code] : 'internal';
      this.ctx.logger.warn(
        { event: 'computer_stream.upstream_failed', code },
        'desktop stream failed',
      );
      this.close(closeCodeOf(err), 'desktop stream failed');
    }
  }

  /**
   * Refresh this viewer's shared session row so other replicas keep counting it. A row that
   * vanished (the store was unreachable for longer than the live window) is registered again,
   * unless the desktop filled up meanwhile. A store failure is retried on the next beat.
   */
  private async beat(): Promise<void> {
    const { store, logger } = this.ctx;
    const { u: userId, a: agentId } = this.adm.claims;
    try {
      if (this.ended || (await store.touchSession(userId, this.id))) return;
      const ok = await store.openSession(userId, agentId, this.id, this.ctx.maxViewers);
      if (ok && this.ended) await store.closeSession(userId, this.id);
      else if (!ok) this.close(ComputerStreamClose.viewerLimit, 'viewer limit reached');
    } catch (err) {
      logger.warn({ event: 'computer_stream.heartbeat_failed', err: String(err) }, 'heartbeat');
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
    const { u: userId, a: agentId } = this.adm.claims;
    const seen = this.generation;
    // Both reads run together, but the ownership verdict is applied first: a viewer who no longer
    // owns the agent gets the same close as before, and nothing derived from the status read.
    const [owned, status] = await Promise.all([
      checkOwnership(this.ctx.agents, userId, agentId),
      getDesktopStatus(this.ctx.computer, userId, agentId).then(
        (st): StatusRead => ({ st }),
        (err: unknown): StatusRead => ({ err }),
      ),
    ]);
    if (owned === 'not_found') return ComputerStreamClose.agentGone;
    return this.applyStatus(status, seen);
  }

  /** A close code for a status read of a desktop the viewer owns; otherwise refreshes the lock. */
  private async applyStatus(read: StatusRead, seen: number): Promise<number | undefined> {
    if ('err' in read) return closeOnStatusError(read.err);
    try {
      const { st } = read;
      if (st.vmId !== this.adm.claims.vm || st.state !== VmState.RUNNING) {
        return ComputerStreamClose.vmSleeping;
      }
      const holder = userHolds(st.lock) && (await this.readHolder(false));
      if (seen === this.generation) {
        this.lock = st.lock;
        this.holder = holder;
        this.syncGrant();
      }
    } catch (err) {
      return closeOnStatusError(err);
    }
    return undefined;
  }
}
