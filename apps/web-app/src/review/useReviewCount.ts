import { useEffect, useState } from 'react';
import type { ReviewApi } from './reviewApi';

/** How often the pending count is read while the tab is visible. */
export const REVIEW_POLL_MS = 30_000;
/** Window event the Review page fires after a decision; the count reads again at once. */
export const REVIEW_CHANGED_EVENT = 'magnet:review-changed';

/** Starts and stops a poll of `load` with the tab's visibility; returns the cleanup. */
function pollWhileVisible(load: () => void): () => void {
  let timer: ReturnType<typeof setInterval> | undefined;
  const stop = (): void => {
    clearInterval(timer);
    timer = undefined;
  };
  const sync = (): void => {
    if (document.visibilityState !== 'visible') return stop();
    if (timer !== undefined) return;
    load();
    timer = setInterval(load, REVIEW_POLL_MS);
  };
  sync();
  document.addEventListener('visibilitychange', sync);
  return () => {
    stop();
    document.removeEventListener('visibilitychange', sync);
  };
}

/**
 * The number of proposals waiting for review, read from `GET /v1/me/review/summary` now and
 * every 30 s while the tab is visible. A hidden tab stops the poll; a failed read keeps the last
 * count and reports nothing.
 * @param api - the review client; without it the count stays 0 and nothing is read.
 * @returns the pending count.
 */
export function useReviewCount(api: Pick<ReviewApi, 'summary'> | undefined): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    if (!api) return undefined;
    let live = true;
    const load = (): void => {
      api.summary().then(
        (summary) => live && setCount(summary.pending_count),
        () => undefined,
      );
    };
    const stop = pollWhileVisible(load);
    window.addEventListener(REVIEW_CHANGED_EVENT, load);
    return () => {
      live = false;
      stop();
      window.removeEventListener(REVIEW_CHANGED_EVENT, load);
    };
  }, [api]);
  return count;
}
