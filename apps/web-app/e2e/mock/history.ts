interface HistoryItem {
  id: string;
  type: string;
}

const MESSAGE_TYPES = new Set([
  'message.received',
  'agent.reply',
  'agent_message',
  'agent.message',
]);
const DEFAULT_PAGE_MESSAGES = 30;

function byId(a: HistoryItem, b: HistoryItem): number {
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

function pageStart(items: HistoryItem[], messages: number): number {
  let seen = 0;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (MESSAGE_TYPES.has(items[index]?.type ?? '')) seen += 1;
    if (seen === messages) return index;
  }
  return 0;
}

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
