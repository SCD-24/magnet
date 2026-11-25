import { send, withQuery, type ApiConfig } from './api';
import type { ApiEvent, ThreadItem } from './apiTypes';

/** Options of a history page of GET /v1/threads/:id/events. */
export interface HistoryQuery {
  /** Messages per page, 1..100; the server reads 30 when absent. */
  messages?: number;
}

/** An older history page (`before`): items in ascending id order, possibly none. */
export interface HistoryPage {
  events: ThreadItem[];
  /** Cursor of the next older page (send as `before`); null at the start of the thread. */
  prevBefore: string | null;
  /** task.created events, older than the page, of the tasks that end in it (absent: none). */
  endedTasks?: ApiEvent[];
}

/** The latest history page (`latest=true`). */
export interface LatestHistoryPage extends HistoryPage {
  /** task.created events, older than the page, of the thread's unfinished tasks. */
  openTasks: ApiEvent[];
}

/** History paging calls of the thread events API (the after-cursor call stays as it is). */
export interface ThreadPagesApi {
  /** The newest page of a thread's history, with the open tasks older than it. */
  getLatestThreadEvents(threadId: string, opts?: HistoryQuery): Promise<LatestHistoryPage>;
  /** The page of a thread's history just before `before` (a page's `prevBefore`). */
  getThreadEventsBefore(
    threadId: string,
    before: string,
    opts?: HistoryQuery,
  ): Promise<HistoryPage>;
}

function eventsUrl(config: ApiConfig, threadId: string, query: object): string {
  return withQuery(`${config.apiUrl}/v1/threads/${encodeURIComponent(threadId)}/events`, query);
}

/**
 * Creates the history paging client. Every call sends the current bearer token.
 * @param config - base URLs and token getter.
 * @returns the history paging API.
 */
export function threadPagesApi(config: ApiConfig): ThreadPagesApi {
  return {
    getLatestThreadEvents: (threadId, opts = {}) =>
      send<LatestHistoryPage>(config, eventsUrl(config, threadId, { latest: true, ...opts })),
    getThreadEventsBefore: (threadId, before, opts = {}) =>
      send<HistoryPage>(config, eventsUrl(config, threadId, { before, ...opts })),
  };
}
