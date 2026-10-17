import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { ComputerStreamClose } from '@magnet/api-contract';
import { ControlLock, VmKind, VmState } from '@magnet/guard-proto';
import type { Agents, Computer } from '@magnet/guard-proto';
import type { createLogger } from '@magnet/service-kit';
import { WebSocket } from 'ws';
import type { RawData } from 'ws';
import { checkOwnership, getDesktopStatus } from './computer.js';
import type { TicketClaims } from './computer.js';
import { AsyncQueue } from './async-queue.js';
import type { LiveViewStore } from './computer-view-store.js';
import { RfbInputFilter } from './rfb-filter.js';

const MS_PER_SECOND = 1000;
const MAX_TIMER_MS = 2_147_483_647;
const CLOSE_UNSUPPORTED = 1003;
const CLOSE_PROTOCOL = 1002;
const noop = (): void => undefined;

/** A viewer that passed every check. */
export interface Admitted {
  claims: TicketClaims;
  lock: ControlLock;
  /** The VM kind that hosts the desktop, fixed at admission (a settings change applies on the next wake). */
  kind: VmKind;
  /** Epoch seconds at which the viewer's access token expires. */
  tokenExpiresAt: number | undefined;
}

type Upstream = { userId?: string; agentId?: string; kind?: VmKind; data?: Uint8Array };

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
}

/** One viewer: relays frames from the desktop and filtered input back, and watches its health. */
export class Session {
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
    this.queue.push({ userId, agentId, kind: this.adm.kind });
    void this.pump();
    this.timers.push(setInterval(() => void this.poll(), this.ctx.pollMs));
    this.timers.push(setInterval(() => void this.beat(), this.ctx.heartbeatMs));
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
