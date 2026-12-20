import { aliveStatusSchema, type AliveStatus } from '@magnet/runtime-contracts';
import type { ThreadItem } from './api';

const AUTH_CLOSE_CODE = 4401;
const ACCOUNT_CLOSE_CODE = 4403;
const BACKOFF_BASE_MS = 500;
const BACKOFF_MAX_MS = 15000;
const BACKOFF_FACTOR = 2;

export interface StreamHandlers {
  onEvent: (event: ThreadItem) => void;
  onAuthError: () => void;
  onReconnect: () => void;
  onAlive?: (taskId: string, queued?: boolean, status?: AliveStatus) => void;
  onSubAgents?: (taskId: string) => void;
}

export type StreamFactory = (handlers: StreamHandlers) => () => void;

export interface StreamOptions extends StreamHandlers {
  url: string;
  getToken: () => string | null;
  onTokenChange?: (cb: () => void) => () => void;
  renew?: () => Promise<RenewOutcome>;
}

type RenewOutcome = 'renewed' | 'rejected' | 'unavailable';

interface StreamState {
  socket: WebSocket | null;
  timer: ReturnType<typeof setTimeout> | undefined;
  attempt: number;
  connects: number;
  closed: boolean;
  lastId: string | null;
  resuming: boolean;
  ready: boolean;
  authRetried: boolean;
}

function handleReady(opts: StreamOptions, state: StreamState, replayedCount: unknown): void {
  state.attempt = 0;
  state.ready = true;
  state.authRetried = false;
  const replayed = state.resuming && typeof replayedCount === 'number';
  if (state.connects > 1 && !replayed) opts.onReconnect();
}

interface AliveFields {
  taskId?: unknown;
  subAgents?: unknown;
  queued?: unknown;
  status?: unknown;
}

export function parseAliveStatus(raw: unknown): AliveStatus | undefined {
  const parsed = aliveStatusSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

function handleAlive(opts: StreamOptions, frame: AliveFields): void {
  if (typeof frame.taskId !== 'string') return;
  const status = parseAliveStatus(frame.status);
  if (status) opts.onAlive?.(frame.taskId, frame.queued === true, status);
  else if (frame.queued === true) opts.onAlive?.(frame.taskId, true);
  else opts.onAlive?.(frame.taskId);
  if (frame.subAgents === true) opts.onSubAgents?.(frame.taskId);
}

function handleMessage(opts: StreamOptions, state: StreamState, data: unknown): void {
  let frame: { type?: string; event?: ThreadItem; replayed?: unknown } & AliveFields;
  try {
    frame = JSON.parse(String(data));
  } catch {
    return;
  }
  if (frame.type === 'ready') handleReady(opts, state, frame.replayed);
  if (frame.type === 'alive') handleAlive(opts, frame);
  if (frame.type === 'resync') {
    state.lastId = null;
    opts.onReconnect();
  }
  if (frame.type === 'event' && frame.event) {
    opts.onEvent(frame.event);
    const { id } = frame.event;
    if (typeof id === 'string' && (state.lastId === null || id > state.lastId)) state.lastId = id;
  }
}

function scheduleReconnect(opts: StreamOptions, state: StreamState): void {
  const delay = Math.min(BACKOFF_BASE_MS * BACKOFF_FACTOR ** state.attempt, BACKOFF_MAX_MS);
  state.attempt += 1;
  state.timer = setTimeout(() => connect(opts, state), delay);
}

function handleAuthClose(
  opts: StreamOptions,
  state: StreamState,
  renew: () => Promise<RenewOutcome>,
): void {
  if (state.authRetried) {
    opts.onAuthError();
    return;
  }
  state.authRetried = true;
  const generation = state.connects;
  renew()
    .catch((): RenewOutcome => 'unavailable')
    .then((outcome) => {
      if (state.closed || state.connects !== generation) return;
      if (outcome === 'renewed') connect(opts, state);
      else if (outcome === 'rejected') opts.onAuthError();
      else {
        state.authRetried = false;
        scheduleReconnect(opts, state);
      }
    });
}

function handleClose(opts: StreamOptions, state: StreamState, code: number): void {
  if (state.closed) return;
  state.ready = false;
  if (code === ACCOUNT_CLOSE_CODE) return;
  if (code !== AUTH_CLOSE_CODE) {
    state.authRetried = false;
    scheduleReconnect(opts, state);
  } else if (opts.renew) {
    handleAuthClose(opts, state, opts.renew);
  } else {
    opts.onAuthError();
  }
}

function connect(opts: StreamOptions, state: StreamState): void {
  const socket = new WebSocket(opts.url);
  state.socket = socket;
  state.connects += 1;
  state.ready = false;
  socket.onopen = () => {
    state.resuming = state.lastId !== null;
    const after = state.lastId === null ? {} : { after: state.lastId };
    socket.send(JSON.stringify({ type: 'auth', token: opts.getToken(), ...after }));
  };
  socket.onmessage = (message) => handleMessage(opts, state, message.data);
  socket.onclose = (event) => handleClose(opts, state, event.code);
}

function reconnectNow(opts: StreamOptions, state: StreamState): void {
  if (state.closed || state.ready) return;
  clearTimeout(state.timer);
  if (state.socket) state.socket.onclose = null;
  state.socket?.close();
  connect(opts, state);
}

export function openStream(opts: StreamOptions): () => void {
  const state: StreamState = {
    socket: null,
    timer: undefined,
    attempt: 0,
    connects: 0,
    closed: false,
    lastId: null,
    resuming: false,
    ready: false,
    authRetried: false,
  };
  connect(opts, state);
  const off = opts.onTokenChange?.(() => reconnectNow(opts, state));
  return () => {
    state.closed = true;
    off?.();
    clearTimeout(state.timer);
    state.socket?.close();
  };
}
