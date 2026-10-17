import type { ThreadItem } from './api';

const AUTH_CLOSE_CODE = 4401;
const BACKOFF_BASE_MS = 500;
const BACKOFF_MAX_MS = 15000;
const BACKOFF_FACTOR = 2;

/** Callbacks supplied by the UI. */
export interface StreamHandlers {
  onEvent: (event: ThreadItem) => void;
  onAuthError: () => void;
  /** Called when a connection after the first one is ready, so missed events can be fetched. */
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
}

function handleMessage(opts: StreamOptions, state: StreamState, data: unknown): void {
  let frame: { type?: string; event?: ThreadItem };
  try {
    frame = JSON.parse(String(data));
  } catch {
    return;
  }
  if (frame.type === 'ready') {
    state.attempt = 0;
    if (state.connects > 1) opts.onReconnect();
  }
  if (frame.type === 'event' && frame.event) opts.onEvent(frame.event);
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
  socket.onopen = () => socket.send(JSON.stringify({ type: 'auth', token: opts.getToken() }));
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
 * exponential backoff. Close code 4401 is reported via onAuthError and not retried. A token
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
