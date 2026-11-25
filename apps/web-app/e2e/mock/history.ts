/** One item of a thread's history, as far as paging is concerned. */
interface HistoryItem {
  id: string;
  type: string;
}

/** Types a page counts as messages, like platform-api. */
const MESSAGE_TYPES = new Set([
  'message.received',
  'agent.reply',
  'agent_message',
  'agent.message',
]);
const DEFAULT_PAGE_MESSAGES = 30;

/** Code-unit order, as the app sorts ids. */
function byId(a: HistoryItem, b: HistoryItem): number {
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

/** Index of the `messages`-th newest message, else 0 (the start of the thread). */
function pageStart(items: HistoryItem[], messages: number): number {
  let seen = 0;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (MESSAGE_TYPES.has(items[index]?.type ?? '')) seen += 1;
    if (seen === messages) return index;
  }
  return 0;
}

/**
 * The body of GET /v1/threads/:id/events: a history page for `latest=true` or `before=<id>`
 * (`messages` per page, 30 by default), else the whole history as the `after` paging answers it.
 * The latest page lists no open tasks: no fixture has an unfinished task older than its page.
 * @param all - the thread's items; ids ascend in time, like the server's.
 * @param url - parsed request URL.
 * @returns the response body.
 */
export function historyBody(all: unknown[], url: URL): unknown {
  const before = url.searchParams.get('before');
  const latest = url.searchParams.get('latest') === 'true';
  if (!latest && before === null) return { events: all, nextAfter: null };
  const sorted = [...(all as HistoryItem[])].sort(byId);
  const older = before === null ? sorted : sorted.filter((item) => item.id < before);
  const start = pageStart(older, Number(url.searchParams.get('messages') ?? DEFAULT_PAGE_MESSAGES));
  const prevBefore = start > 0 ? older[start]?.id : null;
  const page = { events: older.slice(start), prevBefore };
  return latest ? { ...page, openTasks: [] } : page;
}
