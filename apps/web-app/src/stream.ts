import { aliveStatusSchema, type AliveStatus } from '@magnet/runtime-contracts';
import type { ThreadItem } from './api';

const AUTH_CLOSE_CODE = 4401;
/** The account is not approved (pending, rejected or suspended): reconnecting cannot help. */
const ACCOUNT_CLOSE_CODE = 4403;
const BACKOFF_BASE_MS = 500;
const BACKOFF_MAX_MS = 15000;
const BACKOFF_FACTOR = 2;

/** Callbacks supplied by the UI. */
export interface StreamHandlers {
  onEvent: (event: ThreadItem) => void;
  onAuthError: () => void;
  /**
   * Called when missed events cannot be replayed by the server: a connection after the first
   * one is ready without having resumed from a last event id, or the server sent `resync`.
   * Subscribers should reload what they show.
   */
  onReconnect: () => void;
  /** A task of the account is still being worked on. Carries no event: only restarts clocks.
   * `queued` is true (and only then passed) when the task waits behind an earlier task.
   * `status` (only passed when the frame carries a valid one) says the step is retrying or slow. */
  onAlive?: (taskId: string, queued?: boolean, status?: AliveStatus) => void;
  /**
   * The alive frame was repeated for this task because one of its sub-agents is running: the
   * task has sub-agents to list. Follows onAlive for the same frame.
   */
  onSubAgents?: (taskId: string) => void;
}

/** Opens a stream and returns its close function. */
export type StreamFactory = (handlers: StreamHandlers) => () => void;

/** Options of openStream. */
export interface StreamOptions extends StreamHandlers {
  url: string;
  getToken: () => string | null;
  /** Subscribes to token renewals (returns unsubscribe); a renewal cuts a pending backoff short. */
  onTokenChange?: (cb: () => void) => () => void;
  /** Renews the credentials after a 4401 close; without it a 4401 is reported via onAuthError. */
  renew?: () => Promise<RenewOutcome>;
}

type RenewOutcome = 'renewed' | 'rejected' | 'unavailable';

interface StreamState {
  socket: WebSocket | null;
  timer: ReturnType<typeof setTimeout> | undefined;
  attempt: number;
  connects: number;
  closed: boolean;
  /** Id of the newest event received; sent as `after` on the next connection. */
  lastId: string | null;
  /** Whether the current connection asked the server to replay after `lastId`. */
  resuming: boolean;
  /** Whether the current connection has received the server's ready frame. */
  ready: boolean;
  /** Whether a 4401 was answered with a renewal and no other close or ready frame has followed. */
  authRetried: boolean;
}

function handleReady(opts: StreamOptions, state: StreamState, replayedCount: unknown): void {
  state.attempt = 0;
  state.ready = true;
  state.authRetried = false;
  // A server that does not report `replayed` predates resume: nothing was replayed.
  const replayed = state.resuming && typeof replayedCount === 'number';
  if (state.connects > 1 && !replayed) opts.onReconnect();
}

interface AliveFields {
  taskId?: unknown;
  subAgents?: unknown;
  queued?: unknown;
  status?: unknown;
}

/**
 * The live step status of an alive frame, or undefined when it has none or an invalid one.
 * @param raw - the frame's `status` field, untrusted.
 */
export function parseAliveStatus(raw: unknown): AliveStatus | undefined {
  const parsed = aliveStatusSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

/** An alive frame; one repeated for a task waiting on a sub-agent also carries that notice. */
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
    // The gap cannot be replayed: forget the cursor and let subscribers reload.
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
        // No fresh token was obtained, so the next 4401 may still trigger a renewal.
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
    // The post-renewal socket did not fail on auth, so a later 4401 is a new expiry.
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

/**
 * Connects to the platform-api stream, authenticates on open and reconnects with capped
 * exponential backoff, resuming from the last event id it saw. Close code 4401 calls `renew`
 * once and reconnects with the new token on 'renewed'; 'rejected', a second 4401 on the socket
 * opened right after a renewal, or a missing `renew` is reported via onAuthError and not retried,
 * and 'unavailable' falls back to the normal backoff. Close code 4403 (account not approved) is
 * not retried. A token change reconnects at once only when
 * the socket is not ready (cutting a pending backoff short); a ready socket stays open.
 * @param opts - url, token getter and handlers.
 * @returns a function that closes the stream for good.
 */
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
