import {
  ComputerStreamClose,
  type ComputerViewState,
  type ComputerViewTicket,
} from '@magnet/api-contract';
import { ApiError } from '../api';
import type { RenewResult } from '../auth';
import { computerStreamTarget, type ComputerAccess } from '../computerApi';
import { loadRfb, type RfbClient } from './rfbLoader';

/** How long the document may stay hidden before the live view disconnects. */
export const HIDDEN_DISCONNECT_MS = 60_000;
/** How long a wake may take before the live view gives up. */
export const WAKE_TIMEOUT_MS = 120_000;
/** How long the WebSocket/RFB handshake may take before the live view times out (longer than hidden disconnect). */
export const CONNECT_TIMEOUT_MS = 90_000;

const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;

/** Where a live view is: nothing open, waiting for the computer, opening, showing, or over. */
export type LivePhase = 'idle' | 'waking' | 'connecting' | 'live' | 'ended';

/**
 * Why a live view ended: the session ended, the agent is gone, the computer went to sleep, the
 * viewer limit was hit, the stream failed, the connection dropped, it was idle in a hidden tab,
 * the computer cannot start, went offline or did not wake in time, or a ticket request failed.
 */
export type LiveEnd =
  | 'session'
  | 'gone'
  | 'asleep'
  | 'full'
  | 'failed'
  | 'dropped'
  | 'idle'
  | 'not_ready'
  | 'offline'
  | 'timeout'
  | 'error';

/** What {@link useLiveView} needs. */
export interface LiveViewOptions {
  access: ComputerAccess;
  agentId: string;
  /** Latest state of the computer; a wake waits for it to run. */
  state: ComputerViewState | undefined;
  /** False while the Computer tab is not showing: the live view then disconnects. */
  active: boolean;
  /**
   * Called with the id of the viewer the open connection's ticket names (`viewer_id`), and with
   * undefined once the connection is gone: Take over sends it so only this tab's stream gets input.
   */
  onViewer?: (viewerId: string | undefined) => void;
  /** Called as a wake starts, so the status can show and poll `waking`. */
  onWake: () => void;
  /** Called when a live view ends by itself (not by {@link LiveViewControl.stop}). */
  onEnded: (end: LiveEnd) => void;
  /** True while this window drives the computer: a hidden page then keeps the connection. */
  driving?: boolean;
  /** Called before the view disconnects because the tab was left or the panel closed. */
  beforeDisconnect?: () => void;
  /** Called when the user has pressed a key or the pointer on the canvas while it is interactive. */
  onInput?: () => void;
  /** Called for Shift+F12 on the canvas: the user leaves the remote keyboard. */
  onLeaveKeyboard?: () => void;
}

/** What the live view shows. */
export interface View {
  phase: LivePhase;
  end?: LiveEnd | undefined;
}

/** The idle view. */
export const IDLE: View = { phase: 'idle' };

const END_BY_CLOSE_CODE: Record<number, LiveEnd> = {
  [ComputerStreamClose.sessionEnded]: 'session',
  [ComputerStreamClose.agentGone]: 'gone',
  [ComputerStreamClose.vmSleeping]: 'asleep',
  [ComputerStreamClose.viewerLimit]: 'full',
  [ComputerStreamClose.upstreamFailed]: 'failed',
};

/** One connection attempt; replaced by the next, and ignored once it is no longer current. */
interface Session {
  ws: WebSocket | null;
  rfb: RfbClient | null;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** Whether this attempt was opened right after a renewal; another 4401 then ends the view. */
  retried: boolean;
  /** Whether a renewal is in flight, so the socket's own disconnect is not an end. */
  renewing: boolean;
}

function newSession(retried = false): Session {
  return { ws: null, rfb: null, timer: undefined, retried, renewing: false };
}

function isRunning(state: ComputerViewState | undefined): boolean {
  return state === 'agent' || state === 'user';
}

function endOf(error: unknown): LiveEnd {
  if (!(error instanceof ApiError)) return 'error';
  if (error.code === 'unauthorized') return 'session';
  if (error.status === HTTP_NOT_FOUND) return 'gone';
  if (error.status === HTTP_CONFLICT) return 'not_ready';
  return 'error';
}

/**
 * The single view-only noVNC session behind the Computer tab. It owns the socket and the canvas so
 * the inline view and the expanded viewer can show the same one. A fresh ticket is requested for
 * every connect, and the gateway's close codes (4401, 4404, 4409, 4429, 4502) map to end reasons.
 */
export class LiveSession {
  private session: Session | null = null;
  private interactive = false;

  /**
   * @param host - the element noVNC draws into.
   * @param options - reads the latest options.
   * @param show - publishes the view.
   */
  constructor(
    readonly host: HTMLElement,
    private readonly options: () => LiveViewOptions,
    private readonly show: (view: View) => void,
  ) {
    // Capturing on the host sees keys before noVNC, which swallows Tab and Escape.
    host.addEventListener('keydown', this.onKey, true);
    host.addEventListener('pointerdown', this.onPointer, true);
  }

  private readonly onKey = (event: KeyboardEvent): void => {
    if (!this.interactive) return;
    if (event.key === 'F12' && event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      this.options().onLeaveKeyboard?.();
      return;
    }
    this.options().onInput?.();
  };

  private readonly onPointer = (): void => {
    if (this.interactive) this.options().onInput?.();
  };

  /**
   * Turns input on or off on the current connection without reconnecting: the same noVNC client
   * flips between view only and driving. Turning it on moves focus into the canvas.
   * @param on - true to send the user's keys and pointer to the computer.
   */
  readonly setInteractive = (on: boolean): void => {
    this.interactive = on;
    const rfb = this.session?.rfb;
    if (rfb) this.applyInteractive(rfb);
    if (on) rfb?.focus();
  };

  /** Moves keyboard focus into the canvas. */
  readonly focusCanvas = (): void => {
    this.session?.rfb?.focus();
  };

  private applyInteractive(rfb: RfbClient): void {
    rfb.viewOnly = !this.interactive;
    rfb.focusOnClick = this.interactive;
    rfb.showDotCursor = this.interactive;
  }

  /** Closes the socket and clears the canvas. */
  readonly teardown = (): void => {
    const current = this.session;
    this.session = null;
    if (current) {
      this.options().onViewer?.(undefined);
      clearTimeout(current.timer);
      current.rfb?.disconnect();
      current.ws?.close();
    }
    this.host.replaceChildren();
  };

  /** Closes everything and returns to idle. */
  readonly stop = (): void => {
    this.teardown();
    this.show(IDLE);
  };

  /** Wakes the computer when needed and opens the view-only stream. */
  readonly watch = (): void => {
    this.teardown();
    const s = newSession();
    this.session = s;
    if (isRunning(this.options().state)) void this.connect(s);
    else void this.wake(s);
  };

  /** Ends the attempt that is current for a reason; later calls for a replaced attempt do nothing. */
  private readonly finish = (s: Session, end: LiveEnd): void => {
    if (this.session !== s) return;
    this.teardown();
    this.show({ phase: 'ended', end });
    this.options().onEnded(end);
  };

  /** Ends a wake in progress when the computer reports offline. */
  readonly checkOffline = (phase: LivePhase, state: ComputerViewState | undefined): void => {
    if (phase === 'waking' && this.session && state === 'offline')
      this.finish(this.session, 'offline');
  };

  /** Ends the current attempt as idle (the document stayed hidden). */
  readonly idle = (): void => {
    if (this.session) this.finish(this.session, 'idle');
  };

  private async wake(s: Session): Promise<void> {
    const { access, agentId, onWake } = this.options();
    this.show({ phase: 'waking' });
    s.timer = setTimeout(() => this.finish(s, 'timeout'), WAKE_TIMEOUT_MS);
    // Asking for a ticket is what wakes the computer; show and poll `waking` while it does.
    onWake();
    try {
      const issued = await access.api.createViewTicket(agentId);
      if (this.session !== s) return;
      clearTimeout(s.timer);
      await this.connect(s, issued);
    } catch (error) {
      this.finish(s, endOf(error));
    }
  }

  private async connect(s: Session, issued?: ComputerViewTicket): Promise<void> {
    const { access, agentId } = this.options();
    this.show({ phase: 'connecting' });
    s.timer = setTimeout(() => this.finish(s, 'timeout'), CONNECT_TIMEOUT_MS);
    try {
      const [Rfb, ticket] = await Promise.all([
        loadRfb(),
        issued ?? access.api.createViewTicket(agentId),
      ]);
      if (this.session !== s) return;
      const token = access.getToken();
      if (!token) throw new ApiError(HTTP_UNAUTHORIZED, 'unauthorized');
      const target = computerStreamTarget(access.streamUrl, agentId, ticket.ticket, token);
      const ws = new WebSocket(target.url, target.protocols);
      s.ws = ws;
      this.options().onViewer?.(ticket.viewer_id);
      ws.addEventListener('close', (event) => this.onClose(s, event.code));
      this.view(s, new Rfb(this.host, ws, { shared: true }));
    } catch (error) {
      this.finish(s, endOf(error));
    }
  }

  /** Maps a close code to an end; a 4401 renews the credentials once and reconnects. */
  private onClose(s: Session, code: number): void {
    const renew = this.options().access.renew;
    if (code !== ComputerStreamClose.sessionEnded)
      this.finish(s, END_BY_CLOSE_CODE[code] ?? 'dropped');
    else if (!renew || s.retried) this.finish(s, 'session');
    else void this.renewAndReconnect(s, renew);
  }

  private async renewAndReconnect(s: Session, renew: () => Promise<RenewResult>): Promise<void> {
    s.renewing = true;
    const outcome = await renew().catch((): RenewResult => 'unavailable');
    if (this.session !== s) return;
    if (outcome === 'rejected') return this.finish(s, 'session');
    if (outcome === 'unavailable') return this.finish(s, 'dropped');
    this.teardown();
    const next = newSession(true);
    this.session = next;
    await this.connect(next);
  }

  /** Configures the noVNC client as view only and reports its connect and disconnect. */
  private view(s: Session, rfb: RfbClient): void {
    rfb.scaleViewport = true;
    this.applyInteractive(rfb);
    s.rfb = rfb;
    rfb.addEventListener('connect', () => {
      if (this.session !== s) return;
      clearTimeout(s.timer);
      s.retried = false;
      this.show({ phase: 'live' });
    });
    rfb.addEventListener('disconnect', () => {
      if (!s.renewing) this.finish(s, 'dropped');
    });
  }
}
