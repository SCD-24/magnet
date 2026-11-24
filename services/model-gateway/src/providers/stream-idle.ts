/** Default idle limit (ms) for a streamed provider call: 2 minutes without any response bytes. */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 120_000;

/**
 * Default content ceiling (ms): 10 minutes of response bytes (e.g. only SSE pings) without a
 * single content event. Pings prove the connection is alive, not that the model is producing.
 */
export const DEFAULT_STREAM_CONTENT_TIMEOUT_MS = 600_000;

/** Why a stream was declared stalled. */
export type StallReason = 'no_bytes' | 'no_content';

/** What the stream was doing when it was aborted. */
export interface StallDetails {
  reason: StallReason;
  msSinceLastByte: number;
  msSinceLastContent: number;
  elapsedMs: number;
  taskId?: string;
}

/** Raised when a provider stream stalls. Carries no status: the gateway retries it MAX_STALL_RETRIES times, then maps it to Unavailable. */
export class StreamStalledError extends Error {
  readonly details: StallDetails | undefined;

  constructor(details?: StallDetails) {
    super('model provider stream stalled');
    this.name = 'StreamStalledError';
    this.details = details;
  }
}

/** SDK stream slice: event subscription and abort. */
type IdleStream = { on(event: string, fn: () => void): unknown; abort(): void };

/** Limits for {@link watchIdle}; `contentMs` unset means no content ceiling. */
export type IdleLimits = { idleMs: number; contentMs?: number };

/** Handle returned by {@link watchIdle}. */
type IdleWatch = {
  stop(): void;
  stalled(): boolean;
  /** Record response bytes (any, including pings): resets the byte timer only. */
  touch(): void;
  /** Timing snapshot taken when the watchdog fired; undefined until then. */
  details(): StallDetails | undefined;
};

/** Two timers over one stream: bytes (`idleMs`) and content (`contentMs`). */
class IdleWatcher {
  private readonly startedAt = Date.now();
  private lastByte = this.startedAt;
  private lastContent = this.startedAt;
  private stall: StallDetails | undefined;
  private stopped = false;
  private byteTimer: ReturnType<typeof setTimeout> | undefined;
  private contentTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly stream: IdleStream,
    private readonly limits: IdleLimits,
  ) {
    this.armContent();
    this.armBytes();
  }

  private live(): boolean {
    return !this.stopped && this.stall === undefined;
  }

  private fire(reason: StallReason): void {
    if (!this.live()) return;
    const now = Date.now();
    this.stall = {
      reason,
      msSinceLastByte: now - this.lastByte,
      msSinceLastContent: now - this.lastContent,
      elapsedMs: now - this.startedAt,
    };
    this.clear();
    this.stream.abort();
  }

  private clear(): void {
    clearTimeout(this.byteTimer);
    clearTimeout(this.contentTimer);
  }

  private armBytes(): void {
    clearTimeout(this.byteTimer);
    if (this.live()) this.byteTimer = setTimeout(() => this.fire('no_bytes'), this.limits.idleMs);
  }

  private armContent(): void {
    clearTimeout(this.contentTimer);
    const { contentMs } = this.limits;
    if (this.live() && contentMs !== undefined) {
      this.contentTimer = setTimeout(() => this.fire('no_content'), contentMs);
    }
  }

  touch = (): void => {
    this.lastByte = Date.now();
    this.armBytes();
  };

  content = (): void => {
    this.lastContent = Date.now();
    this.armContent();
    this.touch();
  };

  stop = (): void => {
    this.stopped = true;
    this.clear();
  };

  stalled = (): boolean => this.stall !== undefined;

  details = (): StallDetails | undefined => this.stall;
}

/**
 * Abort a stream when it goes quiet. Two timers run from the start: `no_bytes` fires after
 * `idleMs` without response bytes (reset by `touch()` and by every listed event), and `no_content`
 * fires after `contentMs` without a listed event.
 * @param stream - SDK stream exposing `on` and `abort`.
 * @param events - event names that count as content (they also count as bytes).
 * @param limits - byte idle limit and optional content ceiling, or a single idle limit in ms.
 * @returns `stop()`, `stalled()`, `touch()` and `details()`.
 */
export function watchIdle(
  stream: IdleStream,
  events: string[],
  limits: number | IdleLimits,
): IdleWatch {
  const watcher = new IdleWatcher(stream, typeof limits === 'number' ? { idleMs: limits } : limits);
  for (const e of events) stream.on(e, watcher.content);
  return watcher;
}
