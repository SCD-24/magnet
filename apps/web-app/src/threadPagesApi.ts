import { send, withQuery, type ApiConfig } from './api';
import type { ApiEvent, ThreadItem } from './apiTypes';

export interface HistoryQuery {
  messages?: number;
}

export interface HistoryPage {
  events: ThreadItem[];
  prevBefore: string | null;
  endedTasks?: ApiEvent[];
}

export interface LatestHistoryPage extends HistoryPage {
  openTasks: ApiEvent[];
}

export interface ThreadPagesApi {
  getLatestThreadEvents(threadId: string, opts?: HistoryQuery): Promise<LatestHistoryPage>;
  getThreadEventsBefore(
    threadId: string,
    before: string,
    opts?: HistoryQuery,
  ): Promise<HistoryPage>;
}

function eventsUrl(config: ApiConfig, threadId: string, query: object): string {
  return withQuery(`${config.apiUrl}/v1/threads/${encodeURIComponent(threadId)}/events`, query);
}

export function threadPagesApi(config: ApiConfig): ThreadPagesApi {
  return {
    getLatestThreadEvents: (threadId, opts = {}) =>
      send<LatestHistoryPage>(config, eventsUrl(config, threadId, { latest: true, ...opts })),
    getThreadEventsBefore: (threadId, before, opts = {}) =>
      send<HistoryPage>(config, eventsUrl(config, threadId, { before, ...opts })),
  };
}
