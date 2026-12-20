import type { Api, HistoryPage, ThreadItem } from '../api';
import { mergeLog } from './threadLog';

export interface WalkArgs {
  api: Api;
  threadId: string;
  isActive: () => boolean;
}

export interface Walked {
  events: ThreadItem[];
  prevBefore: string | null;
  tasks: ThreadItem[];
}

export interface Opened extends Walked {
  shown: ThreadItem[];
}

const hasItems = (page: ThreadItem[]): boolean => page.length > 0;

function started(page: HistoryPage): Walked {
  return { events: page.events, prevBefore: page.prevBefore, tasks: page.endedTasks ?? [] };
}

async function walkBefore(
  a: WalkArgs,
  start: Walked,
  done: (page: ThreadItem[]) => boolean,
): Promise<Walked | null> {
  let walked = start;
  let page = start.events;
  while (!done(page) && walked.prevBefore !== null) {
    const cursor = walked.prevBefore;
    const older = await a.api.getThreadEventsBefore(a.threadId, cursor);
    if (!a.isActive()) return null;
    if (older.prevBefore === cursor) throw new Error('The history cursor did not advance.');
    page = older.events;
    const events = [...older.events, ...walked.events];
    const tasks = [...(older.endedTasks ?? []), ...walked.tasks];
    walked = { events, prevBefore: older.prevBefore, tasks };
  }
  return walked;
}

export async function openLatest(a: WalkArgs): Promise<Opened | null> {
  const latest = await a.api.getLatestThreadEvents(a.threadId);
  if (!a.isActive()) return null;
  const walked = await walkBefore(a, started(latest), hasItems);
  if (!walked) return null;
  const shown = mergeLog([], [...latest.openTasks, ...walked.tasks, ...walked.events]);
  return { ...walked, shown };
}

export async function catchUpPages(
  a: WalkArgs,
  known: (id: string) => boolean,
): Promise<Walked | null> {
  const latest = await a.api.getLatestThreadEvents(a.threadId);
  if (!a.isActive()) return null;
  return walkBefore(a, started(latest), (page) => page.some((item) => known(item.id)));
}

export function olderPage(a: WalkArgs, cursor: string): Promise<Walked | null> {
  return walkBefore(a, { events: [], prevBefore: cursor, tasks: [] }, hasItems);
}
