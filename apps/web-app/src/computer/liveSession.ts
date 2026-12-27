import {
  ComputerStreamClose,
  type ComputerViewState,
  type ComputerViewTicket,
} from '@magnet/api-contract';
import { ApiError } from '../api';
import type { RenewResult } from '../auth';
import { computerStreamTarget, type ComputerAccess } from '../computerApi';
import { loadRfb, type RfbClient } from './rfbLoader';
import { createVncPacer, type VncPacer } from './vncPacer';

export const HIDDEN_DISCONNECT_MS = 60_000;
export const WAKE_TIMEOUT_MS = 120_000;
export const CONNECT_TIMEOUT_MS = 90_000;

const INLINE_QUALITY = 4;
const FULL_QUALITY = 6;

const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;

export type LivePhase = 'idle' | 'waking' | 'connecting' | 'live' | 'ended';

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

export interface LiveViewOptions {
  access: ComputerAccess;
  agentId: string;
  state: ComputerViewState | undefined;
  active: boolean;
  onViewer?: (viewerId: string | undefined) => void;
  onWake: () => void;
  onWoken: () => void;
  onEnded: (end: LiveEnd) => void;
  driving?: boolean;
  beforeDisconnect?: () => void;
  onInput?: () => void;
  onLeaveKeyboard?: () => void;
}

export interface View {
  phase: LivePhase;
  end?: LiveEnd | undefined;
}

export const IDLE: View = { phase: 'idle' };

const END_BY_CLOSE_CODE: Record<number, LiveEnd> = {
  [ComputerStreamClose.sessionEnded]: 'session',
  [ComputerStreamClose.agentGone]: 'gone',
  [ComputerStreamClose.vmSleeping]: 'asleep',
  [ComputerStreamClose.viewerLimit]: 'full',
  [ComputerStreamClose.upstreamFailed]: 'failed',
};

interface Session {
  ws: WebSocket | null;
  rfb: RfbClient | null;
  pacer: VncPacer | null;
  timer: ReturnType<typeof setTimeout> | undefined;
  retried: boolean;
  renewing: boolean;
}

function newSession(retried = false): Session {
  return { ws: null, rfb: null, pacer: null, timer: undefined, retried, renewing: false };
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

export class LiveSession {
  private session: Session | null = null;
  private interactive = false;
  private expanded = false;

  constructor(
    readonly host: HTMLElement,
    private readonly options: () => LiveViewOptions,
    private readonly show: (view: View) => void,
  ) {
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

  readonly setInteractive = (on: boolean): void => {
    this.interactive = on;
    const rfb = this.session?.rfb;
    if (rfb) this.applyInteractive(rfb);
    this.session?.pacer?.update();
    if (on) rfb?.focus();
  };

  readonly setExpanded = (on: boolean): void => {
    this.expanded = on;
    const rfb = this.session?.rfb;
    if (rfb) this.applyQuality(rfb);
    this.session?.pacer?.update();
  };

  readonly focusCanvas = (): void => {
    this.session?.rfb?.focus();
  };

  private applyQuality(rfb: RfbClient): void {
    if ('qualityLevel' in rfb) {
      rfb.qualityLevel = this.interactive || this.expanded ? FULL_QUALITY : INLINE_QUALITY;
    }
  }

  private applyInteractive(rfb: RfbClient): void {
    rfb.viewOnly = !this.interactive;
    rfb.focusOnClick = this.interactive;
    rfb.showDotCursor = this.interactive;
    this.applyQuality(rfb);
  }

  readonly teardown = (): void => {
    const current = this.session;
    this.session = null;
    if (current) {
      this.options().onViewer?.(undefined);
      clearTimeout(current.timer);
      current.pacer?.stop();
      current.rfb?.disconnect();
      current.ws?.close();
    }
    this.host.replaceChildren();
  };

  readonly stop = (): void => {
    this.teardown();
    this.show(IDLE);
  };

  readonly watch = (): void => {
    this.teardown();
    const s = newSession();
    this.session = s;
    if (isRunning(this.options().state)) void this.connect(s);
    else void this.wake(s);
  };

  private readonly finish = (s: Session, end: LiveEnd): void => {
    if (this.session !== s) return;
    this.teardown();
    this.show({ phase: 'ended', end });
    this.options().onEnded(end);
  };

  readonly checkOffline = (phase: LivePhase, state: ComputerViewState | undefined): void => {
    if (phase === 'waking' && this.session && state === 'offline')
      this.finish(this.session, 'offline');
  };

  readonly idle = (): void => {
    if (this.session) this.finish(this.session, 'idle');
  };

  private async wake(s: Session): Promise<void> {
    const { access, agentId, onWake } = this.options();
    this.show({ phase: 'waking' });
    s.timer = setTimeout(() => this.finish(s, 'timeout'), WAKE_TIMEOUT_MS);
    onWake();
    try {
      const issued = await access.api.createViewTicket(agentId);
      if (this.session !== s) return;
      clearTimeout(s.timer);
      this.options().onWoken();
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
      s.pacer = createVncPacer(ws, this.host, () => this.interactive || this.expanded);
      this.options().onViewer?.(ticket.viewer_id);
      ws.addEventListener('close', (event) => this.onClose(s, event.code));
      this.view(s, new Rfb(this.host, ws, { shared: true }));
    } catch (error) {
      this.finish(s, endOf(error));
    }
  }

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
