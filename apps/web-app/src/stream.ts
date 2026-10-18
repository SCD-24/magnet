import type { ThreadItem } from './api';

const AUTH_CLOSE_CODE = 4401;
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
}

/** Opens a stream and returns its close function. */
export type StreamFactory = (handlers: StreamHandlers) => () => void;

/** Options of openStream. */
export interface StreamOptions extends StreamHandlers {
  url: string;
  getToken: () => string | null;
  /** Subscribes to token renewals (returns unsubscribe); the socket reopens on each one. */
  onTokenChange?: (cb: () => void) => () => void;
}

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
}

function handleMessage(opts: StreamOptions, state: StreamState, data: unknown): void {
  let frame: { type?: string; event?: ThreadItem; replayed?: unknown };
  try {
    frame = JSON.parse(String(data));
  } catch {
    return;
  }
  if (frame.type === 'ready') {
    state.attempt = 0;
    // A server that does not report `replayed` predates resume: nothing was replayed.
    const replayed = state.resuming && typeof frame.replayed === 'number';
    if (state.connects > 1 && !replayed) opts.onReconnect();
  }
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

function handleClose(opts: StreamOptions, state: StreamState, code: number): void {
  if (state.closed) return;
  if (code === AUTH_CLOSE_CODE) {
    opts.onAuthError();
    return;
  }
  const delay = Math.min(BACKOFF_BASE_MS * BACKOFF_FACTOR ** state.attempt, BACKOFF_MAX_MS);
  state.attempt += 1;
  state.timer = setTimeout(() => connect(opts, state), delay);
}

function connect(opts: StreamOptions, state: StreamState): void {
  const socket = new WebSocket(opts.url);
  state.socket = socket;
  state.connects += 1;
  socket.onopen = () => {
    state.resuming = state.lastId !== null;
    const after = state.lastId === null ? {} : { after: state.lastId };
    socket.send(JSON.stringify({ type: 'auth', token: opts.getToken(), ...after }));
  };
  socket.onmessage = (message) => handleMessage(opts, state, message.data);
  socket.onclose = (event) => handleClose(opts, state, event.code);
}

function reconnectNow(opts: StreamOptions, state: StreamState): void {
  if (state.closed) return;
  clearTimeout(state.timer);
  if (state.socket) state.socket.onclose = null;
  state.socket?.close();
  connect(opts, state);
}

/**
 * Connects to the platform-api stream, authenticates on open and reconnects with capped
 * exponential backoff, resuming from the last event id it saw. Close code 4401 is reported via onAuthError and not retried. A token
 * renewal reopens the socket so it authenticates with the new token.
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
