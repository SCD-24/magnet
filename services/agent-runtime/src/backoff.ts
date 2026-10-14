/** Exponential growth factor between attempts. */
export const BACKOFF_FACTOR = 2;

/** Backoff bounds, ms. */
export interface BackoffOptions {
  baseMs: number;
  maxMs: number;
}

/** One-shot capped exponential timer. */
export interface Backoff {
  /** Schedule the next run unless one is pending or the backoff is cancelled. */
  schedule(): void;
  /** Restart the delay sequence from the base. */
  reset(): void;
  /** Clear the pending timer and refuse further schedules. */
  cancel(): void;
}

/**
 * Create a capped exponential backoff timer.
 * @param options - base and max delay.
 * @param run - invoked when the timer fires.
 * @returns schedule/reset/cancel controls.
 */
export function createBackoff(options: BackoffOptions, run: () => void): Backoff {
  let cancelled = false;
  let timer: NodeJS.Timeout | undefined;
  let attempt = 0;
  return {
    schedule() {
      if (cancelled || timer !== undefined) return;
      const delay = Math.min(options.baseMs * BACKOFF_FACTOR ** attempt, options.maxMs);
      attempt += 1;
      timer = setTimeout(() => {
        timer = undefined;
        run();
      }, delay);
    },
    reset() {
      attempt = 0;
    },
    cancel() {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    },
  };
}
