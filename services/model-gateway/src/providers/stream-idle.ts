export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 120_000;

export const DEFAULT_STREAM_CONTENT_TIMEOUT_MS = 600_000;

export type StallReason = 'no_bytes' | 'no_content';

export interface StallDetails {
  reason: StallReason;
  msSinceLastByte: number;
  msSinceLastContent: number;
  elapsedMs: number;
  taskId?: string;
}

export class StreamStalledError extends Error {
  readonly details: StallDetails | undefined;

  constructor(details?: StallDetails) {
    super('model provider stream stalled');
    this.name = 'StreamStalledError';
    this.details = details;
  }
}

type IdleStream = { on(event: string, fn: () => void): unknown; abort(): void };

export type IdleLimits = { idleMs: number; contentMs?: number };

type IdleWatch = {
  stop(): void;
  stalled(): boolean;
  touch(): void;
  details(): StallDetails | undefined;
};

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

export function watchIdle(
  stream: IdleStream,
  events: string[],
  limits: number | IdleLimits,
): IdleWatch {
  const watcher = new IdleWatcher(stream, typeof limits === 'number' ? { idleMs: limits } : limits);
  for (const e of events) stream.on(e, watcher.content);
  return watcher;
}
