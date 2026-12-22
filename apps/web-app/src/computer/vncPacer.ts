const FBU_REQUEST_TYPE = 3;
const FBU_REQUEST_BYTES = 10;
export const INLINE_FBU_INTERVAL_MS = 150;

export interface VncPacer {
  update: () => void;
  stop: () => void;
}

type SendPayload = Parameters<WebSocket['send']>[0];

interface PacerState {
  ws: WebSocket;
  origSend: (data: SendPayload) => void;
  isFast: () => boolean;
  pending: SendPayload | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
  lastSentAt: number;
  inView: boolean;
  stopped: boolean;
}

function bytesOf(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

export function isIncrementalFbu(data: unknown): boolean {
  const bytes = bytesOf(data);
  return (
    bytes !== null &&
    bytes.byteLength === FBU_REQUEST_BYTES &&
    bytes[0] === FBU_REQUEST_TYPE &&
    bytes[1] === 1
  );
}

function canSend(ws: WebSocket): boolean {
  return ws.readyState === undefined || ws.readyState === WebSocket.OPEN;
}

function clearPacerTimer(state: PacerState): void {
  clearTimeout(state.timer);
  state.timer = undefined;
}

function flushPacer(state: PacerState): void {
  clearPacerTimer(state);
  if (state.stopped || state.pending === undefined) return;
  const data = state.pending;
  state.pending = undefined;
  state.lastSentAt = performance.now();
  if (canSend(state.ws)) state.origSend(data);
}

function schedulePacer(state: PacerState): void {
  clearPacerTimer(state);
  if (state.stopped || state.pending === undefined) return;
  if (document.hidden || (!state.isFast() && !state.inView)) return;
  const wait = state.isFast() ? 0 : INLINE_FBU_INTERVAL_MS - (performance.now() - state.lastSentAt);
  if (wait <= 0) flushPacer(state);
  else state.timer = setTimeout(() => flushPacer(state), wait);
}

function observeHost(host: HTMLElement, onChange: (visible: boolean) => void) {
  if (typeof IntersectionObserver === 'undefined') return null;
  const observer = new IntersectionObserver((entries) => {
    const entry = entries[entries.length - 1];
    if (entry) onChange(entry.isIntersecting);
  });
  observer.observe(host);
  return observer;
}

function attachWatchers(state: PacerState, host: HTMLElement): () => void {
  const onVisibility = (): void => {
    if (document.hidden) clearPacerTimer(state);
    else schedulePacer(state);
  };
  document.addEventListener('visibilitychange', onVisibility);
  const observer = observeHost(host, (visible) => {
    state.inView = visible;
    if (visible) schedulePacer(state);
    else if (!state.isFast()) clearPacerTimer(state);
  });
  return () => {
    document.removeEventListener('visibilitychange', onVisibility);
    observer?.disconnect();
  };
}

function newPacerState(ws: WebSocket, isFast: () => boolean): PacerState {
  return {
    ws,
    origSend: ws.send.bind(ws),
    isFast,
    pending: undefined,
    timer: undefined,
    lastSentAt: 0,
    inView: true,
    stopped: false,
  };
}

function wrapSend(state: PacerState): void {
  state.ws.send = (data: SendPayload): void => {
    if (!state.stopped && isIncrementalFbu(data)) {
      state.pending = data;
      schedulePacer(state);
      return;
    }
    flushPacer(state);
    state.origSend(data);
  };
}

export function createVncPacer(ws: WebSocket, host: HTMLElement, isFast: () => boolean): VncPacer {
  if (typeof ws.send !== 'function') return { update: () => undefined, stop: () => undefined };
  const state = newPacerState(ws, isFast);
  wrapSend(state);
  const detach = attachWatchers(state, host);
  return {
    update: () => schedulePacer(state),
    stop: () => {
      state.stopped = true;
      state.pending = undefined;
      clearPacerTimer(state);
      detach();
      ws.send = state.origSend;
    },
  };
}
