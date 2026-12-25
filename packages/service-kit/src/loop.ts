import type { Logger } from './logger.js';

export interface PeriodicLoop {
  readonly enabled: boolean;
  stop(): Promise<void>;
}

export interface PeriodicLoopOptions {
  readonly intervalMs: number;
  readonly run: () => Promise<unknown>;
  readonly logger: Logger;
  readonly errorEvent: string;
  readonly errorMessage: string;
  readonly errorFields?: Record<string, unknown>;
  readonly immediate?: boolean;
  readonly unref?: boolean;
}

const DISABLED: PeriodicLoop = { enabled: false, stop: () => Promise.resolve() };

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function trimSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

async function runOnce(options: PeriodicLoopOptions): Promise<void> {
  try {
    await options.run();
  } catch (err) {
    options.logger.error(
      { event: options.errorEvent, ...options.errorFields, err: errorMessage(err) },
      options.errorMessage,
    );
  }
}

export function startPeriodicLoop(options: PeriodicLoopOptions): PeriodicLoop {
  if (options.intervalMs <= 0) return DISABLED;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let inFlight: Promise<void> = Promise.resolve();
  const tick = (): void => {
    timer = undefined;
    inFlight = runOnce(options).finally(schedule);
  };
  const schedule = (): void => {
    if (stopped) return;
    timer = setTimeout(tick, options.intervalMs);
    if (options.unref !== false) timer.unref();
  };
  if (options.immediate === true) tick();
  else schedule();
  const stop = async (): Promise<void> => {
    stopped = true;
    clearTimeout(timer);
    await inFlight;
  };
  return { enabled: true, stop };
}
