/** Default idle limit (ms) for a streamed provider call: 2 minutes without any event. */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 120_000;

/** Raised when a provider stream sends no event for the idle limit. Carries no status: the gateway retries it MAX_STALL_RETRIES times, then maps it to Unavailable. */
export class StreamStalledError extends Error {
  constructor() {
    super('model provider stream stalled');
    this.name = 'StreamStalledError';
  }
}

/** SDK stream slice: event subscription and abort. */
type IdleStream = { on(event: string, fn: () => void): unknown; abort(): void };

/** Handle returned by {@link watchIdle}. */
type IdleWatch = { stop(): void; stalled(): boolean };

/**
 * Abort a stream when no listed event arrives within `idleMs`. The timer starts
 * immediately and resets on every listed event.
 * @param stream - SDK stream exposing `on` and `abort`.
 * @param events - event names that count as activity.
 * @param idleMs - idle limit in milliseconds.
 * @returns `stop()` to clear the timer and `stalled()` to tell whether it fired.
 */
export function watchIdle(stream: IdleStream, events: string[], idleMs: number): IdleWatch {
  let fired = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (): void => {
    clearTimeout(timer);
    if (stopped || fired) return;
    timer = setTimeout(() => {
      fired = true;
      stream.abort();
    }, idleMs);
  };
  for (const e of events) stream.on(e, arm);
  arm();
  return {
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
    stalled: () => fired,
  };
}
