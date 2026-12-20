export const BACKOFF_FACTOR = 2;

export interface BackoffOptions {
  baseMs: number;
  maxMs: number;
}

export interface Backoff {
  schedule(): void;
  reset(): void;
  cancel(): void;
}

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
