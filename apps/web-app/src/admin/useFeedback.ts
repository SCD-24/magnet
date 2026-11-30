import { useCallback, useEffect, useState } from 'react';
import type { FeedbackReport } from '@magnet/api-contract';
import type { AdminFeedbackPage } from '../feedbackApi';
import type { AdminApi } from './adminApi';
import { useFail } from './usePeople';

/** The loaded reports and where paging stands. */
export interface FeedbackData {
  reports: FeedbackReport[];
  /** Cursor of the next, older page; null at the end. */
  next: string | null;
  phase: 'loading' | 'error' | 'ready';
  /** How many reports the latest older page added; null before any older page. */
  added: number | null;
}

const INITIAL: FeedbackData = { reports: [], next: null, phase: 'loading', added: null };

const merge =
  (page: AdminFeedbackPage, older: boolean) =>
  (data: FeedbackData): FeedbackData => ({
    reports: [...(older ? data.reports : []), ...page.reports],
    next: page.nextBefore,
    phase: 'ready',
    added: older ? page.reports.length : null,
  });

/**
 * Loads the first page of feedback, then older pages on demand; a failure keeps loaded reports.
 * @param api - the admin client.
 * @param onUnauthorized - called on a 401.
 * @param onForbidden - called on a 403.
 * @returns the data, `loadMore` and `retry`.
 */
export function useFeedback(api: AdminApi, onUnauthorized: () => void, onForbidden: () => void) {
  const fail = useFail(onUnauthorized, onForbidden);
  const [data, setData] = useState(INITIAL);
  const [request, setRequest] = useState<{ before?: string }>({});
  useEffect(() => {
    let live = true;
    api.listFeedback(request.before).then(
      (page) => live && setData(merge(page, request.before !== undefined)),
      (error: unknown) => {
        if (live && !fail(error)) setData((d) => ({ ...d, phase: 'error' }));
      },
    );
    return () => {
      live = false;
    };
  }, [api, fail, request]);
  const load = useCallback((before: string | undefined) => {
    setData((d) => ({ ...d, phase: 'loading' }));
    setRequest({ before });
  }, []);
  const loadMore = (): void => {
    if (data.phase === 'ready' && data.next !== null) load(data.next);
  };
  return { ...data, loadMore, retry: () => load(request.before) };
}
