import { useCallback, useEffect, useReducer, useState, type Dispatch } from 'react';
import { isUnauthorized } from '../api';
import type { AdminApi } from './adminApi';
import { INITIAL, reduce, view, type ActivityAction, type ActivityState } from './activityState';

export type { ActivityState } from './activityState';

/**
 * Fetches one page and reports the outcome; nothing is reported once `live()` is false.
 * @param api - the admin client.
 * @param cursor - the page cursor, undefined for the first page.
 * @param out - where to send the outcome and the 401 signal.
 * @param out.dispatch - the reducer dispatch.
 * @param out.onUnauthorized - called on a 401.
 * @param live - whether the result is still wanted.
 */
function loadPage(
  api: AdminApi,
  cursor: string | undefined,
  out: { dispatch: Dispatch<ActivityAction>; onUnauthorized: () => void },
  live: () => boolean,
): void {
  out.dispatch({ type: 'start' });
  api.fetchDecisions(cursor).then(
    (page) => live() && out.dispatch({ type: 'page', page, older: cursor !== undefined }),
    (error: unknown) => {
      if (!live()) return;
      if (isUnauthorized(error)) out.onUnauthorized();
      out.dispatch({ type: 'fail', error });
    },
  );
}

/**
 * Loads the first page, then older pages on demand; a failure keeps rows already loaded.
 * @param api - the admin client.
 * @param onUnauthorized - called on a 401.
 * @returns the section state.
 */
export function useActivity(api: AdminApi, onUnauthorized: () => void): ActivityState {
  const [d, dispatch] = useReducer(reduce, INITIAL);
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let alive = true;
    loadPage(api, cursor, { dispatch, onUnauthorized }, () => alive);
    return () => {
      alive = false;
    };
  }, [api, cursor, attempt, onUnauthorized]);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  const showOlder = useCallback(() => setCursor(d.next ?? undefined), [d.next]);
  return { ...view(d), retry, showOlder };
}
