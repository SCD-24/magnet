import { useEffect, useState } from 'react';
import type { ReviewApi } from './reviewApi';

export const REVIEW_POLL_MS = 30_000;
export const REVIEW_CHANGED_EVENT = 'magnet:review-changed';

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
